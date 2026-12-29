"""Pytest global defaults keeping legacy unit tests compatible while production defaults to strict auth."""
from __future__ import annotations

import os

os.environ.setdefault("AUTH_MODE", "single_user")
os.environ.setdefault("REQUIRE_AUTH", "false")
