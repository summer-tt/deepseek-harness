"""Prepare DS.app for local use on macOS with Python 3.9+ and system tools.

Run init once per destination Mac with the login keychain unlocked. Keep the
private key on that host and retain the fingerprint under Application Support.
Run stage NEW_DIRECTORY from the Core checkout after unsigned packaging, or
pass --source PATH_TO_APP for a trusted ad-hoc bundle copied from the builder.
Install only after success. The first change from ad-hoc signing may require
new privacy grants. This local identity does not provide notarization.
"""
import argparse
import hashlib
import os
from pathlib import Path
import plistlib
import re
import secrets
import subprocess
import tempfile

BUNDLE = 'com.deepseek.harness'
NAME = 'DSH Local Desktop Signing'
KEYCHAIN = Path.home() / 'Library/Keychains/login.keychain-db'
PIN = Path.home() / 'Library/Application Support/DSH-LocalSigning/identity.sha1'
SOURCE = Path('apps/desktop/.desktop-build/targets/mac-arm64/unsigned-artifacts/mac-arm64/DeepSeek Harness.app')


def run(tool, *args, data=None):
    # Never include command arguments (including import passwords) in errors.
    result = subprocess.run(['/usr/bin/' + tool, *args], input=data, capture_output=True)
    if result.returncode:
        raise SystemExit(f'{tool} failed ({result.returncode}): {result.stderr.decode(errors="replace")}')
    return result.stdout


def identity(init=False):
    listing = run('security', 'find-identity', '-p', 'codesigning', KEYCHAIN).decode()
    ids = {s.upper() for s in re.findall(r'([A-Fa-f0-9]{40}) "' + re.escape(NAME) + '"', listing)}
    if PIN.exists():
        digest = PIN.read_text().strip()
        if not re.fullmatch('[A-F0-9]{40}', digest) or ids != {digest}:
            raise SystemExit('Missing, changed or ambiguous signing identity. Check login keychain and pin.')
        return digest
    if not init or ids:
        raise SystemExit('Missing pin. For first use run init. If the identity exists, restore its verified pin.')
    PIN.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    with PIN.open('x') as pin, tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        config = root / 'cert.cnf'
        config.write_text('[req]\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\n[ext]\n'
                          'basicConstraints=critical,CA:false\nkeyUsage=critical,digitalSignature\n'
                          'extendedKeyUsage=critical,codeSigning\n')
        key, cert, package = root / 'key', root / 'cert', root / 'identity.p12'
        password = secrets.token_hex(32)
        secret = (password + '\n').encode()
        run('openssl', 'req', '-new', '-x509', '-newkey', 'rsa:3072', '-sha256', '-days', '3650',
            '-config', config, '-subj', '/CN=' + NAME, '-keyout', key, '-out', cert, '-passout', 'stdin', data=secret)
        run('openssl', 'pkcs12', '-export', '-inkey', key, '-in', cert, '-out', package,
            '-passin', 'stdin', '-passout', 'stdin', data=secret * 2)
        # codesign selects identities by SHA-1 certificate fingerprint, not CDHash.
        digest = hashlib.sha1(run('openssl', 'x509', '-in', cert, '-outform', 'DER')).hexdigest().upper()
        run('security', 'import', package, '-k', KEYCHAIN, '-P', password, '-x', '-T', '/usr/bin/codesign')
        pin.write(digest + '\n')
    return identity()


def stage(source, directory):
    digest = identity()
    info = plistlib.loads((source / 'Contents/Info.plist').read_bytes())
    if info['CFBundleIdentifier'] != BUNDLE or directory.resolve().is_relative_to(source.resolve()):
        raise SystemExit('Expected a DS build and separate new staging directory.')
    run('codesign', '--verify', '--deep', '--strict', source)
    details = subprocess.check_output(['/usr/bin/codesign', '-dv', source], stderr=subprocess.STDOUT)
    if b'Signature=adhoc' not in details.splitlines():
        raise SystemExit('Expected the ad-hoc local build, refusing to replace another signature.')
    directory.mkdir(mode=0o700)
    app = directory / 'DS.app'
    run('ditto', source, app)
    # Only replace the outer signature. Preserve Electron flags and JIT entitlements.
    run('codesign', '--force', '--sign', digest, '--keychain', KEYCHAIN, '--timestamp=none',
        '--preserve-metadata=identifier,entitlements,flags,runtime', app)
    requirement = f'identifier "{BUNDLE}" and certificate leaf = H"{digest.lower()}"'
    run('codesign', '--verify', '--deep', '--strict', app)
    run('codesign', '--verify', '-R=' + requirement, app)
    dr = subprocess.check_output(['/usr/bin/codesign', '-dr-', app], stderr=subprocess.STDOUT).decode()
    if 'designated => ' + requirement not in dr.splitlines():
        raise SystemExit('Unexpected designated requirement. Do not install.')
    print(app, requirement, sep='\n')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('init', help='create or verify the local identity')
    staging = commands.add_parser('stage', help='copy, sign and verify a local build')
    staging.add_argument('directory', type=Path, help='new directory for DS.app')
    staging.add_argument('--source', type=Path, default=SOURCE, help='trusted ad-hoc .app bundle')
    args = parser.parse_args(argv)
    if args.command == 'init':
        print(identity(init=True))
    else:
        stage(args.source.resolve(strict=True), args.directory.absolute())


if __name__ == '__main__':
    os.umask(0o077)
    main()
