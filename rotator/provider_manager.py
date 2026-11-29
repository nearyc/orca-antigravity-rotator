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
    ):
        self.settings_path = Path(os.path.expanduser(settings_path))
        self.provider_name = provider_name

    def get_state(self) -> Dict[str, Any]:
        """Reads current settings.json and returns provider mode details."""
        if not self.settings_path.exists():
            return {"exists": False, "mode": "account", "provider": None, "error": None, "data": {}}

        try:
            raw = self.settings_path.read_text(encoding="utf-8")
            data = json.loads(raw)
        except Exception as exc:
            return {
                "exists": True,
                "mode": "unknown",
                "provider": None,
                "error": f"Gagal membaca settings.json: {exc}",
                "data": None,
            }

        if not isinstance(data, dict):
            return {
                "exists": True,
                "mode": "unknown",
                "provider": None,
                "error": "Root settings.json harus berupa object JSON.",
                "data": None,
            }

        raw_provider = data.get("modelProvider")
        provider = raw_provider.strip() if isinstance(raw_provider, str) and raw_provider.strip() else None
        mode = "api" if provider == self.provider_name else "account"
        return {
            "exists": True,
            "mode": mode,
            "provider": provider,
            "error": None,
            "data": data,
        }

    def is_api_mode(self) -> bool:
        return self.get_state()["mode"] == "api"

    def _write_data(self, data: Dict[str, Any]) -> bool:
        try:
            self.settings_path.parent.mkdir(parents=True, exist_ok=True)
            content = json.dumps(data, indent=2, ensure_ascii=False) + "\n"
            self.settings_path.write_text(content, encoding="utf-8")
            return True
        except Exception as exc:
            logger.error(f"Gagal menulis {self.settings_path}: {exc}")
            return False

    def enable_api_fallback(self, dry_run: bool = False) -> bool:
        """Sets modelProvider to 'gemini' in settings.json."""
        state = self.get_state()
        if state["error"] is not None:
            logger.error(state["error"])
            return False

        if state["mode"] == "api":
            return True

        if dry_run:
            logger.info(f"[DRY-RUN] Would set modelProvider='{self.provider_name}' in {self.settings_path}")
            return True

        next_data = dict(state["data"])
        next_data["modelProvider"] = self.provider_name
        if self._write_data(next_data):
            logger.info(f"API fallback aktif: modelProvider='{self.provider_name}' ditulis ke {self.settings_path}")
            return True
        return False

    def restore_account_mode(self, dry_run: bool = False) -> bool:
        """Removes modelProvider from settings.json to restore account-based auth."""
        state = self.get_state()
        if state["error"] is not None:
            logger.error(state["error"])
            return False

        if "modelProvider" not in state["data"]:
            return True

        if dry_run:
            logger.info(f"[DRY-RUN] Would remove modelProvider from {self.settings_path}")
            return True

        next_data = dict(state["data"])
        next_data.pop("modelProvider", None)
        if self._write_data(next_data):
            logger.info(f"Mode akun dipulihkan: modelProvider dihapus dari {self.settings_path}")
            return True
        return False
