#!/usr/bin/env python3
"""CLI interface for Orca ADE Antigravity Auto-Switcher."""

import argparse
import logging
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time

import re

from rotator.account_manager import AccountManager, format_ms_timestamp
from rotator.config import RotatorConfig, DEFAULT_CONFIG_PATH
from rotator.live_view import run_live_monitor
from rotator.notifier import Notifier
from rotator.provider_manager import ProviderManager
from rotator.service import RotatorDaemon
from rotator.terminal_manager import TerminalManager

ANSI_RE = re.compile(r"\x1b\[[0-9;]*m")


def visual_len(s: str) -> int:
    return len(ANSI_RE.sub("", s))


def pad_ansi(s: str, width: int, align: str = "<") -> str:
    vlen = visual_len(s)
    pad = max(0, width - vlen)
    if align == ">":
        return (" " * pad) + s
    return s + (" " * pad)


logging.basicConfig(
    level=logging.INFO,
    format="[%(asctime)s] [%(levelname)s] %(message)s",
    datefmt="%H:%M:%S",
)


def cmd_run(args, config: RotatorConfig):
    if args.dry_run:
        config.auto_resume = not args.no_auto_resume
    if args.strategy:
        config.rotation_strategy = args.strategy
    if args.no_auto_resume:
        config.auto_resume = False

    daemon = RotatorDaemon(config=config, dry_run=args.dry_run)
    daemon.run()


def cmd_status(args, config: RotatorConfig):
    print("=" * 60)
    print("      Orca ADE Antigravity Auto-Switcher Status")
    print("=" * 60)

    # Check daemon lockfile
    lock_file = Path(config.lock_file)
    daemon_running = False
    if lock_file.exists():
        try:
            pid = int(lock_file.read_text().strip())
            # Check if process is running
            os.kill(pid, 0)
            daemon_running = True
            print(f"Daemon Status    : AKTIF (PID: {pid})")
        except (ValueError, OSError):
            print("Daemon Status    : TIDAK AKTIF (Stale lockfile)")
    else:
        print("Daemon Status    : TIDAK AKTIF")

    # Check systemd user service
    try:
        svc_res = subprocess.run(
            ["systemctl", "--user", "is-active", "orca-agy-rotator.service"],
            capture_output=True,
            text=True,
        )
        svc_status = svc_res.stdout.strip()
        print(f"Systemd Service  : {svc_status}")
    except Exception:
        pass

    mgr = AccountManager()
    accounts, active_id, active_account = mgr.fetch_accounts()
    provider_mgr = ProviderManager(
        settings_path=config.agy_settings_path,
        provider_name=config.api_fallback_provider,
        state_path=config.provider_state_path,
    )
    provider_state = provider_mgr.get_state()

    print("-" * 60)
    if provider_state["error"]:
        mode_label = f"读取失败 ({provider_state['error']})"
    elif provider_state["mode"] == "api":
        origin = "自动保底，恢复后自动切回" if provider_state["auto_fallback_active"] else "手动模式，不自动切回"
        mode_label = f"API 模式 (modelProvider: {provider_state['provider']} · {origin})"
    else:
        mode_label = "账号额度模式"
    print(f"Billing Mode     : {mode_label}")
    print(f"API Fallback     : {'启用' if config.api_fallback_enabled else '关闭'} (阈值 < {int(config.low_quota_threshold)}%)")
    if active_account:
        print(f"Akun Aktif       : {active_account.email} (ID: {active_account.id})")
        print(f"Session Quota    : {int(active_account.session_used)}% digunakan")
        print(f"Weekly Quota     : {int(active_account.weekly_used)}% digunakan")
        print(f"Status Kuota     : {'HABIS / LIMIT' if active_account.is_exhausted else 'TERSEDIA'}")
        if active_account.earliest_reset_timestamp:
            print(f"Reset Terdekat   : {format_ms_timestamp(active_account.earliest_reset_timestamp)}")
    else:
        print("Akun Aktif       : Tidak dapat mendeteksi akun aktif")

    print("-" * 60)
    total_acc = len(accounts)
    available_acc = sum(1 for a in accounts if not a.is_exhausted and a.id != active_id)
    print(f"Total Akun       : {total_acc} akun")
    print(f"Akun Cadangan    : {available_acc} akun siap pakai")

    # Check terminals
    term_mgr = TerminalManager()
    terms = term_mgr.list_terminals()
    print("-" * 60)
    print(f"Terminal Terbuka : {len(terms)} terminal")
    active_term = term_mgr.find_active_terminal()
    if active_term:
        print(f"Target Resume    : {active_term.handle} ({active_term.title or 'Terminal'})")
    else:
        print("Target Resume    : Tidak ada terminal aktif")
    print("=" * 60)


def cmd_accounts(args, config: RotatorConfig):
    if getattr(args, "live", False):
        run_live_monitor(config, mask=getattr(args, "mask", False))
        return

    mgr = AccountManager()
    accounts, active_id, active_account = mgr.fetch_accounts()

    if not accounts:
        print("No managed Antigravity accounts found.")
        return

    is_masked = getattr(args, "mask", False)
    dummy_pool = [
        "dev-lead@example.com",
        "worker-alpha@example.com",
        "runner-beta@example.com",
        "agent-gamma@example.com",
        "backup-ops@example.com",
        "standby-pool@example.com",
    ]

    # Terminal context for routing info
    term_mgr = TerminalManager()
    active_term = term_mgr.find_active_terminal()
    session_title = "Terminal 1 · main.py" if is_masked else (active_term.title if active_term else "Active Terminal")

    mask_notice = " \033[32m[PRIVACY MASK: ON]\033[0m" if is_masked else ""
    print("=" * 95)
    print(f" {'STATUS':<14} | {'EMAIL' + mask_notice:<43} | {'SESSION':<10} | {'WEEKLY':<10} | {'RESET TERDEKAT'}")
    print("=" * 95)
    for idx, acc in enumerate(accounts):
        is_active = (acc.id == active_id)
        email_str = dummy_pool[idx % len(dummy_pool)] if is_masked else acc.email

        # Quota tag with in-use indicator
        if is_active:
            quota_tag = "\033[1;32m● IN USE\033[0m"
            prefix = "\033[1;32m▶\033[0m"
            email_display = f"\033[1m{email_str}\033[0m"
        elif acc.is_exhausted:
            quota_tag = "\033[31m✕ EXHAUST\033[0m"
            prefix = " "
            email_display = f"\033[90m{email_str}\033[0m"
        else:
            quota_tag = "\033[36m○ READY\033[0m"
            prefix = " "
            email_display = email_str

        session_pct = f"{int(acc.session_used)}%"
        weekly_pct = f"{int(acc.weekly_used)}%"
        reset_str = format_ms_timestamp(acc.earliest_reset_timestamp)

        col_status = pad_ansi(f"{prefix} {quota_tag}", 15)
        col_email = pad_ansi(email_display, 34)
        print(f" {col_status} | {col_email} | {session_pct:<10} | {weekly_pct:<10} | {reset_str}")
        if is_active:
            print(f"  \033[90m╰─\033[0m \033[32mTarget sesi:\033[0m \033[1m{session_title}\033[0m (Akun aktif untuk sesi ini)")

    print("=" * 95)
    print("💡 \033[1mMode Live:\033[0m Jalankan '\033[36m./main.py live\033[0m' (tekan 'm' untuk toggle mask). Flag '\033[36m--mask\033[0m' untuk menyembunyikan akun asli.")


def cmd_switch(args, config: RotatorConfig):
    mgr = AccountManager()
    accounts, active_id, active_account = mgr.fetch_accounts()

    if args.account:
        # Match by email or ID
        target_acc = next(
            (a for a in accounts if a.email == args.account or a.id == args.account),
            None,
        )
        if not target_acc:
            print(f"Akun '{args.account}' tidak ditemukan di daftar akun Orca.")
            return
    else:
        # Auto-pick best
        candidate, reason, reset_info = mgr.find_best_candidate(strategy=config.rotation_strategy)
        if not candidate:
            if reason == "all_exhausted":
                reset_str = reset_info.get("human_readable") if reset_info else "Unknown"
                print(f"Semua akun telah mencapai limit kuota! Reset terdekat: {reset_str}")
            else:
                print(f"Tidak dapat memilih akun pengganti (alasan: {reason}).")
            return
        target_acc = candidate

    old_email = active_account.email if active_account else "Unknown"
    print(f"Beralih akun: {old_email} -> {target_acc.email}...")
    success = mgr.switch_account(target_acc, dry_run=args.dry_run)
    if success:
        print(f"Berhasil berganti ke akun {target_acc.email}!")
        if config.notifications_enabled:
            notifier = Notifier(enabled=True)
            notifier.notify_switch(old_email, target_acc.email, "Manual switch CLI", dry_run=args.dry_run)
    else:
        print("Gagal mengganti akun.")


def cmd_resume(args, config: RotatorConfig):
    term_mgr = TerminalManager()
    target_handle = args.terminal
    term = term_mgr.find_active_terminal(target_handle=target_handle)

    if not term:
        print("Tidak ada terminal aktif yang ditemukan untuk dikirimi perintah.")
        return

    text = args.text or config.resume_command
    print(f"Mengirim teks '{text}' ke terminal {term.handle} ({term.title or 'Tanpa judul'})...")
    success = term_mgr.send_resume(term.handle, text=text, dry_run=args.dry_run)
    if success:
        print("Perintah resume berhasil dikirim.")
    else:
        print("Gagal mengirim perintah resume.")


def cmd_provider(args, config: RotatorConfig):
    provider_mgr = ProviderManager(
        settings_path=config.agy_settings_path,
        provider_name=config.api_fallback_provider,
        state_path=config.provider_state_path,
    )
    action = args.action or "status"
    if action == "status":
        state = provider_mgr.get_state()
        print(f"Settings Path : {provider_mgr.settings_path}")
        print(f"Mode          : {state['mode']}")
        print(f"modelProvider : {state['provider'] or '(unset)'}")
        print(f"Auto Fallback : {state['auto_fallback_active']}")
        if state["error"]:
            print(f"Error         : {state['error']}")
    elif action == "api":
        ok = provider_mgr.enable_api_fallback(dry_run=args.dry_run, auto=False)
        print("已手动切换至 API 模式 (modelProvider=gemini，不会自动切回)。" if ok else "切换 API 模式失败。")
    elif action == "account":
        ok = provider_mgr.restore_account_mode(dry_run=args.dry_run)
        print("已切回账号模式（已移除 modelProvider）。" if ok else "切回账号模式失败。")


def cmd_test_notify(args, config: RotatorConfig):
    notifier = Notifier(enabled=True)
    print("Menguji desktop notification via notify-send...")
    notifier.notify_switch(
        old_email="akun-lama@example.com",
        new_email="akun-baru@example.com",
        reason="Pengujian sistem notifikasi",
    )
    print("Notifikasi pengujian telah dikirim.")


def cmd_install_service(args, config: RotatorConfig):
    project_dir = Path(__file__).resolve().parent
    python_bin = sys.executable
    service_src = project_dir / "orca-agy-rotator.service"

    unit_dir = Path.home() / ".config" / "systemd" / "user"
    unit_dir.mkdir(parents=True, exist_ok=True)
    target_service_file = unit_dir / "orca-agy-rotator.service"

    # Read template and fill paths
    content = f"""[Unit]
Description=Orca ADE Antigravity Auto-Switcher Daemon
After=graphical-session.target network.target
PartOf=graphical-session.target

[Service]
Type=simple
ExecStart={python_bin} "{project_dir / 'main.py'}" run
WorkingDirectory={project_dir}
Restart=always
RestartSec=5
Environment="PATH={os.environ.get('PATH')}"
Environment="DISPLAY=:0"
Environment="DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/{os.getuid()}/bus"

[Install]
WantedBy=default.target
"""
    with open(target_service_file, "w", encoding="utf-8") as f:
        f.write(content)

    print(f"File service ditulis ke: {target_service_file}")

    # Reload systemd and enable service
    try:
        subprocess.run(["systemctl", "--user", "daemon-reload"], check=True)
        subprocess.run(["systemctl", "--user", "enable", "--now", "orca-agy-rotator.service"], check=True)
        print("Service 'orca-agy-rotator.service' berhasil diaktifkan dan dijalankan!")
        print("Periksa status dengan: systemctl --user status orca-agy-rotator.service")
    except Exception as e:
        print(f"Terjadi kesalahan saat mengaktifkan service: {e}")


def cmd_uninstall_service(args, config: RotatorConfig):
    try:
        subprocess.run(["systemctl", "--user", "stop", "orca-agy-rotator.service"], check=False)
        subprocess.run(["systemctl", "--user", "disable", "orca-agy-rotator.service"], check=False)
        target_service_file = Path.home() / ".config" / "systemd" / "user" / "orca-agy-rotator.service"
        if target_service_file.exists():
            target_service_file.unlink()
        subprocess.run(["systemctl", "--user", "daemon-reload"], check=False)
        print("Service 'orca-agy-rotator.service' berhasil dihentikan dan dihapus.")
    except Exception as e:
        print(f"Error saat uninstall service: {e}")


def main():
    base_parser = argparse.ArgumentParser(add_help=False)
    base_parser.add_argument(
        "--config",
        "-c",
        type=Path,
        default=None,
        help="Path ke file konfigurasi JSON",
    )
    base_parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Simulasi aksi (tidak benar-benar mengganti akun atau mengirim resume)",
    )

    parser = argparse.ArgumentParser(
        description="Orca ADE Antigravity Auto-Switcher Daemon",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        parents=[base_parser],
    )

    subparsers = parser.add_subparsers(dest="command", help="Perintah yang tersedia")

    # run command
    p_run = subparsers.add_parser("run", parents=[base_parser], help="Jalankan daemon rotator")
    p_run.add_argument(
        "--strategy",
        choices=["smart_quota", "round_robin"],
        help="Strategi rotasi akun",
    )
    p_run.add_argument(
        "--no-auto-resume",
        action="store_true",
        help="Nonaktifkan pengiriman trigger auto-resume ke terminal",
    )

    # status command
    subparsers.add_parser("status", parents=[base_parser], help="Lihat status daemon, akun aktif, dan terminal")

    # accounts command
    p_accounts = subparsers.add_parser("accounts", parents=[base_parser], help="Tampilkan daftar seluruh akun Antigravity dan kuotanya")
    p_accounts.add_argument("--live", "-l", action="store_true", help="Buka monitor real-time interaktif")
    p_accounts.add_argument("--mask", "-m", action="store_true", help="Sembunyikan akun asli dengan email dummy (mode presentasi/screenshot)")

    # live / watch command (live interactive TUI)
    p_live = subparsers.add_parser("live", parents=[base_parser], help="Buka live interactive monitor real-time")
    p_live.add_argument("--mask", "-m", action="store_true", help="Sembunyikan akun asli dengan email dummy (mode presentasi/screenshot)")
    p_watch = subparsers.add_parser("watch", parents=[base_parser], help="Alias untuk perintah live")
    p_watch.add_argument("--mask", "-m", action="store_true", help="Sembunyikan akun asli dengan email dummy (mode presentasi/screenshot)")

    # switch command
    p_switch = subparsers.add_parser("switch", parents=[base_parser], help="Ganti akun Antigravity sekarang")
    p_switch.add_argument("account", nargs="?", help="Email atau ID akun target (opsional)")

    # resume command
    p_resume = subparsers.add_parser("resume", parents=[base_parser], help="Kirim trigger resume ke terminal aktif")
    p_resume.add_argument("--terminal", "-t", help="Handle terminal tertentu")
    p_resume.add_argument("--text", help="Teks perintah resume kustom")

    # provider command
    p_provider = subparsers.add_parser("provider", parents=[base_parser], help="查看或切换 modelProvider（账号模式 / API 保底模式）")
    p_provider.add_argument("action", nargs="?", choices=["status", "api", "account"], default="status", help="操作：status / api / account")

    # test-notify command
    subparsers.add_parser("test-notify", parents=[base_parser], help="Uji notifikasi desktop notify-send")

    # install-service command
    subparsers.add_parser("install-service", parents=[base_parser], help="Pasang dan aktifkan systemd user service")

    # uninstall-service command
    subparsers.add_parser("uninstall-service", parents=[base_parser], help="Hentikan dan copot systemd user service")

    args = parser.parse_args()

    # Load configuration
    config = RotatorConfig.load(args.config)

    # Route command
    cmd = args.command or "run"
    if cmd == "run":
        cmd_run(args, config)
    elif cmd == "status":
        cmd_status(args, config)
    elif cmd == "accounts":
        cmd_accounts(args, config)
    elif cmd in ("live", "watch"):
        run_live_monitor(config, mask=getattr(args, "mask", False))
    elif cmd == "switch":
        cmd_switch(args, config)
    elif cmd == "resume":
        cmd_resume(args, config)
    elif cmd == "provider":
        cmd_provider(args, config)
    elif cmd == "test-notify":
        cmd_test_notify(args, config)
    elif cmd == "install-service":
        cmd_install_service(args, config)
    elif cmd == "uninstall-service":
        cmd_uninstall_service(args, config)
    else:
        parser.print_help()


if __name__ == "__main__":
    main()
