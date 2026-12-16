#!/usr/bin/env python3
"""Проверка архива для аудита TRTS: python3 tools/verify_audit.py TRTS_Audit_….zip [--json]

Состав и SHA-256 по manifest.json, JSON/JSONL, ссылки, перечни статусов, секреты, CSV — с путём и причиной каждой проблемы.
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
from bad_checker.auditverify import main  # noqa: E402

if __name__ == "__main__":
    sys.exit(main())
