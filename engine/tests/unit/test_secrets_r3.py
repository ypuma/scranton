"""Value-aware credential regressions, including legacy data-pair syntax."""
import time

import pytest

from scranton_pipeline.tools.secrets import Redactor

MUST_REDACT = [
    ('password="actual credential"', 'actual credential'),
    ('password = "correct horse battery"', 'correct horse battery'),
    ("password = 'correct horse battery'", 'correct horse battery'),
    ('password = "escaped \\"quote\\" value"', 'quote'),
    ('password=p@ssw0rd', 'p@ssw0rd'),
    ('password = p@ssw0rd', 'p@ssw0rd'),
    ('secret:1', '1'),
    ('password=hidden', 'hidden'),
    ('registered-value Bearer abcdef password=hidden sk-abcdefghijklmnop', 'hidden'),
    ('log password=hidden next=value', 'hidden'),
    ('run --api_key=key --verbose', 'key'),
    ('connected token=opaquevalue successfully', 'opaquevalue'),
    ('result (ready) password=hidden done', 'hidden'),
    ('f(x) password=hidden done', 'hidden'),
    ('log password=hidden api_key=opaquevalue end', 'opaquevalue'),
    ('log "(" password=hidden done', 'hidden'),
    ('password=x;', 'x'),
    ('api_key=x&', 'x'),
    ('?password=hidden&next=ok', 'hidden'),
    ('https://example.test/?password=opaquevalue', 'opaquevalue'),
    ('API_KEY=opaquevalue\nNEXT=value', 'opaquevalue'),
    ('API_KEY=opaquevalue\r\nNEXT=value', 'opaquevalue'),
    ('Cookie: secret=hidden; next=ok', 'hidden'),
    ('API_KEY=sk_live_123456789abcdef', 'sk_live_123456789abcdef'),
    ('export API_KEY=opaquevalue', 'opaquevalue'),
    ('  API_KEY=opaquevalue', 'opaquevalue'),
    ('access_token = abc123', 'abc123'),
    ('token = abc123', 'abc123'),
    ('secret = AbCdEfGhIjKlMnOpQrStUvWxYzAbCdEf', 'AbCdEfGhIjKlMnOpQrStUvWxYzAbCdEf'),
    ('password: p@ssw0rd', 'p@ssw0rd'),
    ('password: "correct horse battery"', 'correct horse battery'),
    ('{"password": "correct horse battery"}', 'correct horse battery'),
    ('{"api_key": "key with spaces"}', 'key with spaces'),
    ('const config = {password: "p@ssw0rd"};', 'p@ssw0rd'),
    ('Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'),
    ('Authorization: Token abc123opaque', 'abc123opaque'),
    ('Authorization: Bearer <token>', '<token>'),
    ('Authorization: Bearer abc123opaque', 'abc123opaque'),
    ('{"Authorization": "Token abc123opaque"}', 'abc123opaque'),
    ('password = 123456;', '123456'),
    ('api-key: abc-xyz', 'abc-xyz'),
]

MUST_KEEP = [
    'password: str',
    'api_key: str | None = None',
    'f(password=password, x)',
    'f(password=password)',
    'Client(api_key=key)',
    'Client(\n    api_key=key,\n)',
    'f(\n    password=password,\n    x=x,\n)',
    'outer(\n    inner(password=password),\n    api_key=key,\n)',
    'f(items=[value], password=password, x=x)',
    'f(label=")", password=password)',
    'def f(password: str = None): pass',
    'f(password = password, x)',
    'password: string;',
    'interface Config { password: string; }',
    'token = None',
    'secret=True',
    'password = False',
    'password = null',
    'password = undefined',
    'API_KEY=None',
    'secret: true',
    'password = True',
    'password = None',
    'password = True;',
    'token = False',
    'token = null',
    'token = undefined',
    '{"secret": false}',
    '{"password": null}',
    'self.api_key = api_key',
    'password = password',
    'api_key = key',
    'secret = settings.secret',
    'password = get_password()',
    "api_key = os.getenv('KEY')",
    'password = get_password() and self.token.value',
    'self.token.value',
    'password = settings.password',
    'password = get_password (argument)',
    'password: Optional[str]',
    'api_key: str | None',
    'const password = credentials.password;',
    'let token = undefined;',
    'let secret = true;',
    'f(api_key=api_key, secret=False)',
    'notpassword = "ordinary text"',
]


@pytest.mark.parametrize('text,secret', MUST_REDACT)
def test_secret_values_redact(text, secret):
    # Guard: restoring the old credential regex leaks special characters, spaces and Token headers.
    redactor = Redactor()
    assert secret not in redactor.redact(text)
    assert '[REDACTED]' in redactor.redact(text)
    assert 'credential' in redactor.scan(text)


@pytest.mark.parametrize('text', MUST_KEEP)
def test_redact_keeps_code_values(text):
    # Guard: removing _credential_is_secret's value checks masks annotations, constants and names.
    redactor = Redactor()
    assert redactor.redact(text) == text
    assert redactor.scan(text) == []


@pytest.mark.parametrize('text', [
    'password = "' + '\\' * 200_000,
    'password = ' + 'a' * 200_000 + '(',
    'password' * 25_000 + ' = name',
    'password=' + 'a' * 200_000,
])
def test_redact_adversarial_line_linear(text):
    start = time.perf_counter()
    redactor = Redactor()
    redactor.redact(text)
    redactor.scan(text)
    assert time.perf_counter() - start < 0.5


@pytest.mark.parametrize("line", [
    "password=private-value-here", "Authorization: Bearer private-value-here",
    'api_key="private-value-here"', "https://user:private-value-here@localhost",
    "-----BEGIN PRIVATE KEY-----\nprivate-value-here\n-----END PRIVATE KEY-----",
])
@pytest.mark.parametrize("overlap", ["private", "value", "here", "password", "Authorization", "unrelated-literal"])
def test_known_token_does_not_break_other_masks(monkeypatch, line, overlap):
    from scranton_pipeline.tools import secrets

    monkeypatch.setattr(secrets, "_KNOWN", set())
    redactor = Redactor([overlap])
    for edge in [None, "start", "end"]:
        result = redactor.redact(line, edge=edge)
        assert not any(word in result for word in ["private", "value", "here"])
        assert "[REDACTED]" in result


def test_label_mask_covers_every_intersection(monkeypatch):
    from scranton_pipeline.tools import secrets

    monkeypatch.setattr(secrets, "_KNOWN", set())
    payload = "X" * 19
    for line in [
        "password=" + payload, "Bearer " + payload, "https://u:" + payload + "@localhost",
        "Authorization: Basic " + payload, "sk-" + payload, 'token="' + payload + ', ' + payload + '"',
        "-----BEGIN PRIVATE KEY-----\n" + payload + "\n-----END PRIVATE KEY-----",
    ]:
        for i in range(len(line)):
            for j in range(i + 1, len(line) + 1):
                secrets._KNOWN.clear()
                redactor = Redactor([line[i:j]])
                for edge in [None, "start", "end"]:
                    assert "X" not in redactor.redact(line, edge=edge), (i, j, edge)


@pytest.mark.parametrize("quote", ['"', "'"])
def test_clipped_quoted_assignment_never_displays_part_of_the_value(monkeypatch, quote):
    from scranton_pipeline.tools import secrets

    monkeypatch.setattr(secrets, "_KNOWN", set())
    redactor = Redactor(["known-literal"])
    text = "password=" + quote + "X" * 30 + " spaces " + "\\" + quote + "X" * 11 + quote
    for i in range(len(text) + 1):
        assert "X" not in redactor.redact(text[:i], edge="end")

def test_quick_scan_never_suppresses_a_credential_pattern():
    from scranton_pipeline.tools import secrets

    labels = ["API_KEY", "aPi-Key", "apiKey", "Access_token", "accessTOKEN", "token", "password",
              "secret", "authorization", "toKen", "paſſword", "apı_Key", "Authorİzation", "accesſ-token"]
    forms = [f'{label}{separator}"data"' for label in labels for separator in [":", "=", '":', "'\t=\t"]]
    examples = [*MUST_KEEP, *(text for text, _ in MUST_REDACT), *forms,
                "authorization: Basic bXk=", "Bearer abc", "sk-" + "c" * 24, "AKIA" + "Q" * 16,
                "https://user:pass@here", "-----BEGIN PRIVATE KEY-----", "gho_" + "q" * 50]
    for line in examples:
        matching = [name for name, pattern in secrets._PATTERNS.items() if pattern.search(line)]
        candidates = dict(secrets._candidates(line))
        assert not set(matching).difference(candidates), line
