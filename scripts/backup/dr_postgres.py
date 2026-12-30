"""Consistent PG18 custom dump; export inside PostgreSQL, independent of the controller runtime."""
from pathlib import Path
import json, re, select, subprocess

KEEPER = b"""
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL idle_in_transaction_session_timeout=0;
SELECT json_build_object(
 'snapshot', pg_export_snapshot(),
 'usage_rows', (SELECT COUNT(*) FROM usage_logs),
 'vm_rows', (SELECT COUNT(*) FROM vms),
 'user_rows', (SELECT COUNT(*) FROM users WHERE deleted_at IS NULL)
);
"""

def validate_config(config):
    if config.get('engine') != 'postgres': raise ValueError('Explicit PostgreSQL configuration required')
    for key in ['container', 'user', 'name']:
        if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}', config.get(key, '')):
            raise ValueError('Invalid PostgreSQL backup ' + key)
    names = config.get('controllers', [])
    if not names or any(not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}', name) for name in names):
        raise ValueError('Explicit controller allowlist required')
    paths = [Path(value) for value in config.get('data_paths', [])]
    if not paths or any(not value.is_absolute() or len(value.parts) < 4 for value in paths):
        raise ValueError('Explicit PostgreSQL data paths required')
    return paths

def raw_database_path(source, config):
    source = Path(source).resolve()
    return any(source == path.resolve() or source.is_relative_to(path.resolve()) for path in validate_config(config))

def snapshot(config, target, log):
    validate_config(config)
    running = []
    for name in config['controllers']:
        result = subprocess.run(['docker', 'inspect', name], capture_output=True, text=True)
        if result.returncode == 0 and json.loads(result.stdout)[0]['State']['Running']: running.append(name)
    if len(running) != 1: raise ValueError('Exactly one running PG controller required for consistent backup')
    target = Path(target); target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with Path(log).open('ab') as errors:
        keeper = subprocess.Popen([
            'docker', 'exec', '-i', config['container'], 'psql', '-X', '-qAt', '-w',
            '-v', 'ON_ERROR_STOP=1', '--username=' + config['user'], '--dbname=' + config['name']
        ], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=errors)
        try:
            keeper.stdin.write(KEEPER)
            keeper.stdin.flush()
            if not select.select([keeper.stdout], [], [], 120)[0]: raise TimeoutError('PG snapshot export timed out')
            line = keeper.stdout.readline()
            if not line: raise RuntimeError('PG snapshot keeper closed before exporting; check private export log')
            row = json.loads(line)
            if not re.fullmatch(r'[0-9A-Fa-f-]{1,64}', row.get('snapshot', '')): raise ValueError('Invalid exported PG snapshot')
            with target.open('wb') as output:
                subprocess.run(['docker', 'exec', config['container'], 'pg_dump', '--format=custom', '--no-owner', '--no-acl', '--username=' + config['user'], '--dbname=' + config['name'], '--snapshot=' + row['snapshot']], stdout=output, stderr=errors, timeout=900, check=True)
            with target.open('rb') as header:
                if header.read(5) != b'PGDMP': raise ValueError('Invalid PG custom dump')
            return {'engine': 'postgres', 'format': 'custom', 'pg_major': 18, **{key: int(row[key]) for key in ['usage_rows', 'vm_rows', 'user_rows']}}
        finally:
            if keeper.poll() is None:
                try: keeper.stdin.write(b'ROLLBACK;\n'); keeper.stdin.flush(); keeper.stdin.close()
                except BrokenPipeError: pass
                try: keeper.wait(timeout=20)
                except subprocess.TimeoutExpired:
                    keeper.terminate(); keeper.wait(timeout=20)
            keeper.stdout.close()
