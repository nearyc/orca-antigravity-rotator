"""Manages ~/.gemini/antigravity-cli/settings.json modelProvider for API fallback."""

import json
import logging
import os
from pathlib import Path
from typing import Any, Dict, Optional


logger = logging.getLogger("orca_rotator.provider_manager")


class ProviderManager:
    """Switches Antigravity CLI between account mode and Gemini API billing mode."""

    def __init__(
        self,
        settings_path: str = "~/.gemini/antigravity-cli/settings.json",
        provider_name: str = "gemini",
        state_path: str = "~/.config/orca/agy-rotator/provider_state.json",
    ):
        self.settings_path = Path(os.path.expanduser(settings_path))
        self.provider_name = provider_name
        self.state_path = Path(os.path.expanduser(state_path))

    def _read_auto_fallback_flag(self) -> bool:
        if not self.state_path.is_file():
            return False
        try:
            data = json.loads(self.state_path.read_text(encoding="utf-8"))
            return bool(isinstance(data, dict) and data.get("auto_fallback_active") is True)
        except Exception:
            return False

    def _write_auto_fallback_flag(self, active: bool, dry_run: bool = False):
        if dry_run:
            return
        try:
            self.state_path.parent.mkdir(parents=True, exist_ok=True)
            payload = {"auto_fallback_active": bool(active)}
            self.state_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
        except Exception as exc:
            logger.debug(f"Gagal menulis state provider {self.state_path}: {exc}")

    def get_state(self) -> Dict[str, Any]:
        """Reads current settings.json and returns provider mode details."""
        if not self.settings_path.exists():
            if self._read_auto_fallback_flag():
                self._write_auto_fallback_flag(False)
            return {
                "exists": False,
                "mode": "account",
                "provider": None,
                "auto_fallback_active": False,
                "error": None,
                "data": {},
            }

        try:
            raw = self.settings_path.read_text(encoding="utf-8")
            data = json.loads(raw)
        except Exception as exc:
            return {
                "exists": True,
                "mode": "unknown",
                "provider": None,
                "auto_fallback_active": False,
                "error": f"Gagal membaca settings.json: {exc}",
                "data": None,
            }

        if not isinstance(data, dict):
            return {
                "exists": True,
                "mode": "unknown",
                "provider": None,
                "auto_fallback_active": False,
                "error": "Root settings.json harus berupa object JSON.",
                "data": None,
            }

        raw_provider = data.get("modelProvider")
        provider = raw_provider.strip() if isinstance(raw_provider, str) and raw_provider.strip() else None
        mode = "api" if provider == self.provider_name else "account"
        auto_flag = self._read_auto_fallback_flag()
        if mode != "api" and auto_flag:
            self._write_auto_fallback_flag(False)
            auto_flag = False
        return {
            "exists": True,
            "mode": mode,
            "provider": provider,
            "auto_fallback_active": mode == "api" and auto_flag,
            "error": None,
            "data": data,
        }

    def is_api_mode(self) -> bool:
        return self.get_state()["mode"] == "api"

    def is_auto_fallback_active(self) -> bool:
        return self.get_state()["auto_fallback_active"]

    def _write_data(self, data: Dict[str, Any]) -> bool:
        try:
            self.settings_path.parent.mkdir(parents=True, exist_ok=True)
            content = json.dumps(data, indent=2, ensure_ascii=False) + "\n"
            self.settings_path.write_text(content, encoding="utf-8")
            return True
        except Exception as exc:
            logger.error(f"Gagal menulis {self.settings_path}: {exc}")
            return False

    def enable_api_fallback(self, dry_run: bool = False, auto: bool = True) -> bool:
        """Sets modelProvider to 'gemini' in settings.json."""
        state = self.get_state()
        if state["error"] is not None:
            logger.error(state["error"])
            return False

        if state["mode"] == "api":
            if not auto and state["auto_fallback_active"]:
                self._write_auto_fallback_flag(False, dry_run=dry_run)
            return True

        if dry_run:
            logger.info(f"[DRY-RUN] Would set modelProvider='{self.provider_name}' in {self.settings_path} (auto={auto})")
            return True

        next_data = dict(state["data"])
        next_data["modelProvider"] = self.provider_name
        if self._write_data(next_data):
            self._write_auto_fallback_flag(auto, dry_run=dry_run)
            logger.info(f"API fallback aktif: modelProvider='{self.provider_name}' ditulis ke {self.settings_path} (auto={auto})")
            return True
        return False

    def restore_account_mode(self, dry_run: bool = False) -> bool:
        """Removes modelProvider from settings.json to restore account-based auth."""
        state = self.get_state()
        if state["error"] is not None:
            logger.error(state["error"])
            return False

        if "modelProvider" not in state["data"]:
            self._write_auto_fallback_flag(False, dry_run=dry_run)
            return True

        if dry_run:
            logger.info(f"[DRY-RUN] Would remove modelProvider from {self.settings_path}")
            return True

        next_data = dict(state["data"])
        next_data.pop("modelProvider", None)
        if self._write_data(next_data):
            self._write_auto_fallback_flag(False, dry_run=dry_run)
            logger.info(f"Mode akun dipulihkan: modelProvider dihapus dari {self.settings_path}")
            return True
        return False
