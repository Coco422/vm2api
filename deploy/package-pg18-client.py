#!/usr/bin/env python3
"""Package pinned PG18 client tools and their private loader without changing host libraries."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess

TOOLS = ('pg_dump', 'pg_restore', 'psql', 'pg_isready')


def run(*args):
    return subprocess.check_output(['docker', *args], text=True).strip()


def package(image, output, prefix):
    if not re.fullmatch(r'sha256:[0-9a-f]{64}', image):
        raise ValueError('an immutable local image ID is required')
    if output.exists():
        raise ValueError('use a fresh owned output directory')
    if not prefix.startswith('/') or '..' in Path(prefix).parts:
        raise ValueError('an absolute install prefix is required')
    assert run('image', 'inspect', '-f', '{{.Os}}/{{.Architecture}}', image) == 'linux/amd64'
    output.mkdir(parents=True)
    bundle = output / 'pg18-client'
    for name in ('bin', 'lib'):
        (bundle / name).mkdir(parents=True)
    wrappers = output / 'pg18-wrappers'
    wrappers.mkdir()
    paths = [f'/usr/lib/postgresql/18/bin/{tool}' for tool in TOOLS]
    deps = set()
    versions = {}
    for tool, path in zip(TOOLS, paths):
        versions[tool] = run('run', '--rm', '--pull=never', '--network=none', '--read-only',
                             '--cap-drop=ALL', '--entrypoint', path, image, '--version')
        if not re.search(r'\b18\.', versions[tool]):
            raise ValueError('client major version is not PostgreSQL 18')
        linked = run('run', '--rm', '--pull=never', '--network=none', '--read-only',
                     '--cap-drop=ALL', '--entrypoint', 'ldd', image, path)
        deps.update(re.findall(r'(/[^\s]+)\s+\(', linked))
    container = run('create', '--label', 'vm2api.build=pg18-client', '--network=none',
                    '--entrypoint', '/bin/true', image)
    try:
        for source in [*paths, *sorted(deps)]:
            target = bundle / ('bin' if source in paths else 'lib') / Path(source).name
            subprocess.run(['docker', 'cp', '-L', f'{container}:{source}', str(target)], check=True)
            data = target.read_bytes()
            if data[:6] != b'\x7fELF\x02\x01' or int.from_bytes(data[18:20], 'little') != 62:
                raise ValueError(f'non-x86_64 ELF client dependency: {target.name}')
            target.chmod(0o755)
    finally:
        subprocess.run(['docker', 'rm', '-v', container], check=True, stdout=subprocess.DEVNULL)
    for tool in TOOLS:
        wrapper = wrappers / tool
        wrapper.write_text(f'#!/bin/sh\nexec "{prefix}/lib/ld-linux-x86-64.so.2" '
                           f'--library-path "{prefix}/lib" "{prefix}/bin/{tool}" "$@"\n')
        wrapper.chmod(0o755)
    files = {str(p.relative_to(output)): hashlib.sha256(p.read_bytes()).hexdigest()
             for p in sorted(output.rglob('*')) if p.is_file()}
    (output / 'manifest.json').write_text(json.dumps({'schema': 1, 'source_image': image,
                                                     'versions': versions, 'files': files}, indent=2) + '\n')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--image', required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--prefix', default='/opt/vm2api/pg18-client')
    args = parser.parse_args()
    package(args.image, args.output.resolve(), args.prefix)
