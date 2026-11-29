"""Unit and integration tests for Orca ADE Antigravity Auto-Switcher."""

import json
import unittest
from unittest.mock import patch, MagicMock
import tempfile
import time
from pathlib import Path

from rotator.account_manager import AccountManager, AccountInfo
from rotator.config import RotatorConfig
from rotator.monitor import LogMonitor, FileWatcher
from rotator.provider_manager import ProviderManager
from rotator.safety import SafetyManager, SingleInstanceLock, LockError
from rotator.service import RotatorDaemon
from rotator.terminal_manager import TerminalManager, TerminalInfo


class TestAccountManager(unittest.TestCase):
    def setUp(self):
        self.mgr = AccountManager()

    def test_quota_percentage_scale_is_already_percent(self):
        raw_json = json.dumps({
            "result": {
                "activeAccountId": "acc-1",
                "accounts": [
                    {
                        "id": "acc-1",
                        "email": "user@example.com",
                        "usage": {
                            "session": {"usedPercent": 25.0},
                            "weekly": {"usedPercent": 50.0},
                        }
                    }
                ]
            }
        })
        with patch("subprocess.run") as mock_run:
            mock_run.return_value = MagicMock(stdout=raw_json)
            accounts, active_id, active_account = self.mgr.fetch_accounts()
            self.assertEqual(len(accounts), 1)
            acc = accounts[0]
            # Must remain 25.0 (0-100 scale, not multiplied by 100)
            self.assertEqual(acc.session_used, 25.0)
            self.assertEqual(acc.weekly_used, 50.0)
            self.assertEqual(f"{int(acc.session_used)}%", "25%")
            self.assertEqual(f"{int(acc.weekly_used)}%", "50%")

    def test_smart_quota_candidate_selection(self):
        # 3 accounts:
        # acc1: active, 100% used
        # acc2: exhausted, 100% used
        # acc3: fresh, 0% used
        accounts = [
            AccountInfo(id="1", email="active@gmail.com", is_active=True, session_used=100.0, weekly_used=100.0),
            AccountInfo(id="2", email="exhausted@gmail.com", is_active=False, session_used=100.0, weekly_used=100.0),
            AccountInfo(id="3", email="fresh@gmail.com", is_active=False, session_used=0.0, weekly_used=0.0),
        ]

        with patch.object(self.mgr, "fetch_accounts", return_value=(accounts, "1", accounts[0])):
            candidate, reason, reset_info = self.mgr.find_best_candidate(strategy="smart_quota")
            self.assertIsNotNone(candidate)
            self.assertEqual(candidate.email, "fresh@gmail.com")
            self.assertEqual(reason, "smart_quota_available")

    def test_all_accounts_exhausted_scenario(self):
        accounts = [
            AccountInfo(id="1", email="acc1@gmail.com", is_active=True, session_used=100.0, weekly_used=100.0, session_resets_at=2000000),
            AccountInfo(id="2", email="acc2@gmail.com", is_active=False, session_used=100.0, weekly_used=100.0, session_resets_at=1000000),
        ]

        with patch.object(self.mgr, "fetch_accounts", return_value=(accounts, "1", accounts[0])):
            candidate, reason, reset_info = self.mgr.find_best_candidate(strategy="smart_quota")
            self.assertIsNone(candidate)
            self.assertEqual(reason, "all_exhausted")
            self.assertIsNotNone(reset_info)
            self.assertEqual(reset_info["account_email"], "acc2@gmail.com")
            self.assertEqual(reset_info["resets_at_ms"], 1000000)

    def test_round_robin_selection(self):
        accounts = [
            AccountInfo(id="1", email="acc1@gmail.com", is_active=True, session_used=100.0, weekly_used=100.0),
            AccountInfo(id="2", email="acc2@gmail.com", is_active=False, session_used=0.0, weekly_used=0.0),
            AccountInfo(id="3", email="acc3@gmail.com", is_active=False, session_used=0.0, weekly_used=0.0),
        ]

        with patch.object(self.mgr, "fetch_accounts", return_value=(accounts, "1", accounts[0])):
            candidate, reason, _ = self.mgr.find_best_candidate(strategy="round_robin")
            self.assertIsNotNone(candidate)
            self.assertEqual(candidate.email, "acc2@gmail.com")


class TestSafetyManager(unittest.TestCase):
    def test_cooldown_enforcement(self):
        safety = SafetyManager(cooldown_seconds=10.0, max_switches_in_window=5, window_seconds=60.0)

        # Initial state: should be allowed
        can_switch, reason = safety.can_switch()
        self.assertTrue(can_switch)

        # Record switch
        safety.record_switch("a@test.com", "b@test.com")

        # Immediate next check: should be blocked by cooldown
        can_switch, reason = safety.can_switch()
        self.assertFalse(can_switch)
        self.assertIn("cooldown", reason.lower())

    def test_circuit_breaker_trip(self):
        safety = SafetyManager(cooldown_seconds=0.0, max_switches_in_window=3, window_seconds=60.0)

        safety.record_switch("a", "b")
        safety.record_switch("b", "c")
        self.assertFalse(safety.is_circuit_breaker_tripped)

        safety.record_switch("c", "d")
        self.assertTrue(safety.is_circuit_breaker_tripped)

        can_switch, reason = safety.can_switch()
        self.assertFalse(can_switch)
        self.assertIn("circuit breaker", reason.lower())


class TestLogMonitor(unittest.TestCase):
    def test_rate_limit_detection(self):
        with tempfile.NamedTemporaryFile("w+", delete=False) as f:
            log_path = f.name

        try:
            patterns = [r"RESOURCE_EXHAUSTED", r"429\s+Too\s+Many\s+Requests", r"Quota\s+exceeded"]
            monitor = LogMonitor(log_files=[log_path], patterns=patterns, monitor_brain=False)

            # Initially empty
            events = monitor.check_for_rate_limits()
            self.assertEqual(len(events), 0)

            # Write regular lines
            with open(log_path, "a") as f:
                f.write("Normal operation line\n")
            events = monitor.check_for_rate_limits()
            self.assertEqual(len(events), 0)

            # Write error line
            with open(log_path, "a") as f:
                f.write("Error: rpc error: code = ResourceExhausted desc = RESOURCE_EXHAUSTED: Quota exceeded\n")

            events = monitor.check_for_rate_limits()
            self.assertEqual(len(events), 1)
            self.assertIn("RESOURCE_EXHAUSTED", events[0].pattern)
        finally:
            Path(log_path).unlink(missing_ok=True)


class TestTerminalManager(unittest.TestCase):
    def test_terminal_selection_priority(self):
        mgr = TerminalManager()

        terminals = [
            TerminalInfo(
                handle="term_bash",
                title="bash",
                preview="ls -la",
                worktree_path="/test",
                connected=True,
                writable=True,
                last_output_at=1000,
                agent_identity=None,
            ),
            TerminalInfo(
                handle="term_agy",
                title="π Polish code",
                preview="Gemini 3.8 Flash thinking...",
                worktree_path="/test",
                connected=True,
                writable=True,
                last_output_at=900,
                agent_identity="antigravity",
            ),
        ]

        with patch.object(mgr, "list_terminals", return_value=terminals):
            best = mgr.find_active_terminal()
            self.assertIsNotNone(best)
            self.assertEqual(best.handle, "term_agy")


class TestProviderFallbackAndRecovery(unittest.TestCase):
    def test_provider_manager_enable_and_restore(self):
        with tempfile.TemporaryDirectory() as tmp:
            settings_file = Path(tmp) / "settings.json"
            state_file = Path(tmp) / "provider_state.json"
            settings_file.write_text(
                json.dumps({"model": "Gemini 4 Hydrogen (High)", "trustedWorkspaces": ["G:\\repo"]}),
                encoding="utf-8",
            )
            pm = ProviderManager(
                settings_path=str(settings_file),
                provider_name="gemini",
                state_path=str(state_file),
            )
            self.assertFalse(pm.is_api_mode())

            self.assertTrue(pm.enable_api_fallback(auto=False))
            self.assertTrue(pm.is_api_mode())
            self.assertFalse(pm.is_auto_fallback_active())
            data = json.loads(settings_file.read_text(encoding="utf-8"))
            self.assertEqual(data["modelProvider"], "gemini")
            self.assertEqual(data["model"], "Gemini 4 Hydrogen (High)")

            self.assertTrue(pm.restore_account_mode())
            self.assertFalse(pm.is_api_mode())
            data_after = json.loads(settings_file.read_text(encoding="utf-8"))
            self.assertNotIn("modelProvider", data_after)
            self.assertEqual(data_after["model"], "Gemini 4 Hydrogen (High)")

            self.assertTrue(pm.enable_api_fallback(auto=True))
            self.assertTrue(pm.is_auto_fallback_active())
            self.assertTrue(pm.restore_account_mode())
            self.assertFalse(pm.is_auto_fallback_active())

    def test_low_threshold_and_bucket_parsing(self):
        mgr = AccountManager()
        raw_json = json.dumps({
            "result": {
                "activeAccountId": "a1",
                "accounts": [
                    {
                        "id": "a1",
                        "email": "a1@example.com",
                        "usage": {
                            "status": "ok",
                            "buckets": [
                                {"group": "Gemini Models", "windowMinutes": 300, "usedPercent": 91},
                                {"group": "Gemini Models", "windowMinutes": 10080, "usedPercent": 20},
                            ],
                        },
                    },
                    {
                        "id": "a2",
                        "email": "a2@example.com",
                        "usage": {
                            "status": "ok",
                            "buckets": [
                                {"group": "Gemini Models", "windowMinutes": 300, "usedPercent": 90},
                                {"group": "Gemini Models", "windowMinutes": 10080, "usedPercent": 92},
                            ],
                        },
                    },
                ],
            }
        })
        with patch("subprocess.run") as mock_run:
            mock_run.return_value = MagicMock(stdout=raw_json)
            accounts, _, _ = mgr.fetch_accounts()
            self.assertTrue(accounts[0].is_low(10.0))
            self.assertTrue(accounts[1].is_low(10.0))
            candidate, reason, _ = mgr.find_best_candidate(min_remaining_percent=10.0)
            self.assertIsNone(candidate)
            self.assertEqual(reason, "all_low")

    def test_daemon_fallback_and_auto_recovery(self):
        with tempfile.TemporaryDirectory() as tmp:
            settings_file = Path(tmp) / "settings.json"
            state_file = Path(tmp) / "provider_state.json"
            settings_file.write_text(json.dumps({"model": "Gemini 4 Hydrogen (High)"}), encoding="utf-8")
            cfg = RotatorConfig(
                cooldown_seconds=0.0,
                auto_resume=False,
                resume_delay_seconds=0.0,
                notifications_enabled=False,
                low_quota_threshold=10.0,
                api_fallback_enabled=True,
                agy_settings_path=str(settings_file),
                provider_state_path=str(state_file),
                lock_file=str(Path(tmp) / "rotator.lock"),
                log_files=[],
                monitor_brain_transcripts=False,
            )
            daemon = RotatorDaemon(config=cfg)

            low_accounts = [
                AccountInfo(id="a1", email="a1@test.com", is_active=True, session_used=95.0, weekly_used=40.0),
                AccountInfo(id="a2", email="a2@test.com", is_active=False, session_used=50.0, weekly_used=92.0),
            ]
            with patch.object(daemon.account_mgr, "fetch_accounts", return_value=(low_accounts, "a1", low_accounts[0])):
                daemon.trigger_rotation("Quota < 10%")
            self.assertTrue(daemon.provider_mgr.is_api_mode())
            self.assertTrue(daemon.provider_mgr.is_auto_fallback_active())

            recovered_accounts = [
                AccountInfo(id="a1", email="a1@test.com", is_active=True, session_used=95.0, weekly_used=40.0),
                AccountInfo(id="a2", email="a2@test.com", is_active=False, session_used=0.0, weekly_used=10.0),
            ]
            with patch.object(daemon.account_mgr, "switch_account", return_value=True) as mock_switch:
                recovered = daemon._try_recover_from_api_mode(recovered_accounts, "a1")
                self.assertTrue(recovered)
                mock_switch.assert_called_once()
                self.assertEqual(mock_switch.call_args[0][0].id, "a2")
            self.assertFalse(daemon.provider_mgr.is_api_mode())

            # Manual API mode must NOT be auto-recovered even when accounts are >= 10%
            self.assertTrue(daemon.provider_mgr.enable_api_fallback(auto=False))
            self.assertTrue(daemon.provider_mgr.is_api_mode())
            self.assertFalse(daemon.provider_mgr.is_auto_fallback_active())
            with patch.object(daemon.account_mgr, "switch_account", return_value=True) as mock_switch:
                recovered_manual = daemon._try_recover_from_api_mode(recovered_accounts, "a1")
                self.assertFalse(recovered_manual)
                mock_switch.assert_not_called()
            self.assertTrue(daemon.provider_mgr.is_api_mode())


if __name__ == "__main__":
    unittest.main()
