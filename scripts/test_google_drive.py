import base64
import contextlib
import hashlib
import importlib.machinery
import importlib.util
import io
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit, urlencode

loader = importlib.machinery.SourceFileLoader('drive_helper', str(Path(__file__).with_name('google-drive')))
spec = importlib.util.spec_from_loader(loader.name, loader)
drive = importlib.util.module_from_spec(spec)
loader.exec_module(drive)


class OAuthTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        patcher = patch.object(drive, 'DIRECTORY', Path(self.temp.name) / 'private')
        patcher.start()
        self.addCleanup(patcher.stop)
        self.client = Path(self.temp.name) / 'client.json'
        self.client.write_text(json.dumps({'installed': {'client_id': 'test.apps.googleusercontent.com', 'client_secret': 'test-only-secret'}}))
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            drive.start(SimpleNamespace(client_json=str(self.client)))
        self.auth = parse_qs(urlsplit(output.getvalue().splitlines()[0]).query)
        self.pending = drive.load('pending.json')

    def response(self, state=None):
        path = Path(self.temp.name) / 'response.txt'
        path.write_text(drive.REDIRECT + '?' + urlencode({'code': 'fake-code', 'state': state or self.pending['state']}))
        return SimpleNamespace(response_file=str(path))

    def test_pkce_scope_and_private_storage(self):
        digest = hashlib.sha256(self.pending['verifier'].encode()).digest()
        expected = base64.urlsafe_b64encode(digest).decode().rstrip('=')
        self.assertEqual(self.auth['code_challenge'], [expected])
        self.assertEqual(self.auth['scope'], [drive.SCOPE])
        self.assertEqual(drive.DIRECTORY.stat().st_mode & 0o777, 0o700)
        self.assertEqual((drive.DIRECTORY / 'client.json').stat().st_mode & 0o777, 0o600)

    def test_bad_state_never_exchanges_code(self):
        with patch.object(drive, 'request_json') as request:
            with self.assertRaisesRegex(SystemExit, 'state mismatch'):
                drive.finish(self.response('wrong-state'))
            request.assert_not_called()

    def test_expired_pending_login_is_rejected(self):
        drive.save('pending.json', {**self.pending, 'created_at': 0})
        with self.assertRaisesRegex(SystemExit, 'expired'):
            drive.finish(self.response())

    def test_success_saves_token_without_printing_it(self):
        output = io.StringIO()
        with patch.object(drive, 'request_json', return_value={'refresh_token': 'private-refresh', 'access_token': 'private-access', 'scope': drive.SCOPE, 'expires_in': 3600}) as request:
            with contextlib.redirect_stdout(output):
                drive.finish(self.response())
            self.assertEqual(request.call_args.args[1]['code_verifier'], self.pending['verifier'])
        self.assertNotIn('private-refresh', output.getvalue())
        self.assertNotIn('private-access', output.getvalue())
        self.assertFalse((drive.DIRECTORY / 'pending.json').exists())
        self.assertEqual((drive.DIRECTORY / 'token.json').stat().st_mode & 0o777, 0o600)

    def test_missing_scope_is_not_saved(self):
        with patch.object(drive, 'request_json', return_value={'refresh_token': 'fake', 'scope': 'openid'}):
            with self.assertRaisesRegex(SystemExit, 'not granted'):
                drive.finish(self.response())
        self.assertFalse((drive.DIRECTORY / 'token.json').exists())

    def test_refresh_keeps_refresh_token(self):
        drive.save('token.json', {'refresh_token': 'private-refresh', 'access_token': 'expired', 'expires_at': 0})
        with patch.object(drive, 'request_json', return_value={'access_token': 'fresh', 'expires_in': 3600}):
            self.assertEqual(drive.access_token(), 'fresh')
        self.assertEqual(drive.load('token.json')['refresh_token'], 'private-refresh')


if __name__ == '__main__':
    unittest.main()
