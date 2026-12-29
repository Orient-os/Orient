#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
python3 -B -m unittest discover -s test/backup582 -p 'test_*.py'
node --test test/integration/sqlite-582-rollback.integration.test.js
