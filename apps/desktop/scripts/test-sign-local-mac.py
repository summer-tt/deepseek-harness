"""macOS integration test. Uses only disposable identities and staged copies."""
import importlib.util
from pathlib import Path
import plistlib
import secrets
import shlex
import os
import subprocess
import sys
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('sign', Path(__file__).with_name('sign-local-mac.py'))
sign = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sign)


@unittest.skipUnless(sys.platform == 'darwin', 'requires macOS codesign')
class LocalSigning(unittest.TestCase):
    def test_upgrade(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            chain = root / 'test.keychain-db'
            sign.KEYCHAIN, sign.PIN = chain, root / 'fingerprint'
            password = secrets.token_hex(32)
            def search_list():
                return shlex.split(sign.run('security', 'list-keychains', '-d', 'user').decode())

            original = search_list()
            sign.run('security', 'create-keychain', '-p', password, chain)
            try:
                # macOS 26 requires the test keychain on the search list even with --keychain.
                current = search_list()
                if str(chain) not in current:
                    sign.run('security', 'list-keychains', '-d', 'user', '-s', *current, chain)
                sign.run('security', 'unlock-keychain', '-p', password, chain)
                with self.assertRaises(SystemExit):
                    sign.identity()
                digest = sign.identity(init=True)
                self.assertEqual(digest, sign.identity(init=True))
                sign.run('security', 'set-key-partition-list', '-S', 'apple-tool:,apple:', '-s', '-k', password, chain)
                source = root / 'DeepSeek Harness.app'
                binary = source / 'Contents/MacOS/Test'
                binary.parent.mkdir(parents=True)
                (source / 'Contents/Info.plist').write_bytes(plistlib.dumps({
                    'CFBundleIdentifier': sign.BUNDLE, 'CFBundleExecutable': 'Test', 'CFBundlePackageType': 'APPL'}))
                hashes = set()
                for version in ('1', '2'):
                    sign.run('clang', '-x', 'c', '-', '-o', binary, data=f'int main(){{return {version};}}'.encode())
                    sign.run('codesign', '-f', '-s', '-', '--options', 'runtime', source)
                    sign.main(['stage', str(root / version), '--source', str(source)])
                    app = root / version / 'DS.app'
                    details = subprocess.check_output(['codesign', '-dvvv', app], stderr=subprocess.STDOUT).decode()
                    self.assertIn('runtime', details)
                    hashes.add(next(line for line in details.splitlines() if line.startswith('CDHash=')))
                self.assertEqual(len(hashes), 2)
                with self.assertRaisesRegex(SystemExit, 'ad-hoc'):
                    sign.stage(app, root / 'already-signed')
                with self.assertRaises(FileExistsError):
                    sign.stage(source, root / '1')
                if os.environ.get('DSH_TEST_ADHOC_APP'):
                    self.check_desktop(Path(os.environ['DSH_TEST_ADHOC_APP']).resolve(strict=True), root)
                sign.PIN.write_text('0' * 40)
                with self.assertRaises(SystemExit):
                    sign.identity(init=True)
            finally:
                try:
                    current = search_list()
                    if str(chain) in current:
                        remaining = [x for x in current if x != str(chain)]
                        sign.run('security', 'list-keychains', '-d', 'user', '-s', *remaining)
                finally:
                    if chain.resolve() == root / 'test.keychain-db':
                        sign.run('security', 'delete-keychain', chain)
                self.assertEqual(search_list(), original)

    def check_desktop(self, source, root):
        def entitlements(app):
            return sign.run('codesign', '-d', '--entitlements', ':-', app)

        original = entitlements(source)
        self.assertTrue(original)
        hashes = set()
        for version in ('a', 'b'):
            fixture = root / f'{version}.app'
            sign.run('ditto', source, fixture)
            resources = fixture / 'Contents/Resources'
            self.assertEqual(resources.resolve(), resources)
            with (resources / 'local-signing-test.txt').open('x') as marker:
                marker.write(version)
            sign.run('codesign', '-f', '-s', '-', '--preserve-metadata=identifier,flags,entitlements,runtime', fixture)
            sign.main(['stage', str(root / version), '--source', str(fixture)])
            app = root / version / 'DS.app'
            self.assertEqual(entitlements(app), original)
            details = subprocess.check_output(['/usr/bin/codesign', '-dvvv', app], stderr=subprocess.STDOUT).decode()
            hashes.add(next(line for line in details.splitlines() if line.startswith('CDHash=')))
        self.assertEqual(len(hashes), 2)
        print('Desktop fixture hashes:', sorted(hashes))


if __name__ == '__main__':
    unittest.main()
