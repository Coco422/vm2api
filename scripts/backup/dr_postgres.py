"""Consistent PG18 custom dump; connection credentials remain in the controller."""
from pathlib import Path
import json, re, select, subprocess

KEEPER = r"""
import {createPgPool} from './src/lib/db/pg/pg-pool.mjs';
import {resolvePgConfig} from './src/lib/db/pg/config.mjs';
const pool=createPgPool(resolvePgConfig(),{maxOverride:1});
const db=await pool.connect();
try {
 await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
 await db.query('SET LOCAL idle_in_transaction_session_timeout=0');
 const {rows:[row]}=await db.query(`SELECT pg_export_snapshot() AS snapshot,
 (SELECT COUNT(*) FROM usage_logs) AS usage_rows,
 (SELECT COUNT(*) FROM vms) AS vm_rows,
 (SELECT COUNT(*) FROM users WHERE deleted_at IS NULL) AS user_rows`);
 process.stdout.write(JSON.stringify(row)+'\n');
 process.stdin.resume();
 await new Promise(resolve=>{process.stdin.once('data',resolve);process.stdin.once('end',resolve)});
 await db.query('ROLLBACK');
} finally {db.release();await pool.end()}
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
        keeper = subprocess.Popen(['docker', 'exec', '-i', '-w', '/opt/vm2api', running[0], 'node', '--input-type=module', '-e', KEEPER], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=errors)
        try:
            if not select.select([keeper.stdout], [], [], 120)[0]: raise TimeoutError('PG snapshot export timed out')
            row = json.loads(keeper.stdout.readline())
            if not re.fullmatch(r'[0-9A-Fa-f-]{1,64}', row.get('snapshot', '')): raise ValueError('Invalid exported PG snapshot')
            with target.open('wb') as output:
                subprocess.run(['docker', 'exec', config['container'], 'pg_dump', '--format=custom', '--no-owner', '--no-acl', '--username=' + config['user'], '--dbname=' + config['name'], '--snapshot=' + row['snapshot']], stdout=output, stderr=errors, timeout=900, check=True)
            with target.open('rb') as header:
                if header.read(5) != b'PGDMP': raise ValueError('Invalid PG custom dump')
            return {'engine': 'postgres', 'format': 'custom', 'pg_major': 18, **{key: int(row[key]) for key in ['usage_rows', 'vm_rows', 'user_rows']}}
        finally:
            if keeper.poll() is None:
                try: keeper.stdin.write(b'release\n'); keeper.stdin.flush(); keeper.stdin.close()
                except BrokenPipeError: pass
                try: keeper.wait(timeout=20)
                except subprocess.TimeoutExpired:
                    keeper.terminate(); keeper.wait(timeout=20)
            keeper.stdout.close()
