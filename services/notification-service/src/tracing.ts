import { constants as osConstants } from 'os';
import { NodeSDK, NodeSDKConfiguration } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';

/*
 * What is redacted, and how far to trust it. ARCHITECTURE.md (Tracing) has the
 * full table and the same list of limits (a spec keeps the two lists equal).
 *
 * EXACT, by structure (no name list):
 *  - URL attributes: every query value, matrix parameter values, query parts
 *    with no `=` or only `=` padding (`?abc`, `?abc==`), the userinfo and the fragment. Path
 *    segments are NOT touched. The paging names keep a plain value;
 *  - header attributes: an allowlist of safe names, everything else is replaced;
 *  - any attribute whose key ends in a credential word (`login.password`);
 *  - db.statement and db.query.text: string and numeric literals become `?`
 *    (comments are skipped, kept as text);
 *  - process.command, process.command_args and process.command_line: the
 *    executable, the node flag names and the script are kept.
 *
 * BEST EFFORT, by pattern: free text (span names, exception messages and
 * stacktraces, every other string attribute, capped at 32 KB). redactText finds
 * URLs, credential names, `Bearer`/`Basic` values, JWTs, fixed secret shapes
 * and URL userinfo in prose. It cannot know what a secret looks like, so it
 * will miss some. Known limits:
 *  - path segments are kept, in URLs and in free text (`/reset/<token>/confirm`)
 *  - a Redis key or other non-SQL command: only quoted and number-led values are replaced, so `reset:<token>` passes
 *  - a secret in prose (`the password is x`) or under a weak name (`pw=x`, `pin=x`, `secret_value=x`, `tokens=x`)
 *  - a name with more than 64 characters before its credential word
 *  - `code=` in free text is not redacted (it is usually an error code); in a URL query every value is
 *  - an encoded scheme word (`%42earer abc`)
 *  - a literal space or an encoded space inside a credential (`Bearer%20ab%20c123` leaves `c123`)
 *  - a space around the equals sign (`password = x`)
 *  - an unquoted colon value keeps every word after the first (`password: my secret` leaves `secret`)
 *  - a quoted value that holds escaped quotes stops at the first one
 *  - an attribute value that is an object (not a string or an array of strings) is not looked into
 *  - the segments after the third of a JWE
 *  - a SQL double-quoted word is read as an identifier
 *  - SQL comment text is kept (only the free-text rules run on it)
 *  - a SQL block comment does not nest: the first closing mark ends it, so a quote after an inner one can open a literal and what follows it can be left
 *  - free text that holds a SQL word (SELECT, INSERT, UPDATE, DELETE, WHERE or FROM) reads every `::` as a cast, so `password::hunter2` next to one is left
 *  - a backslash does not escape a quote in a plain SQL `'...'` literal
 *  - a dollar-quote tag longer than 64 characters is not recognised
 *  - the userinfo of a URL ends at the first `/` after `scheme://`, so a password with a raw `/` is not found, and a `file:` URL has none
 *  - a URL with a `?` or `#` before the `@` in its host part (`https://h?e=a@b.c`, `https://user:pa?ss@host`) is ambiguous: the whole host part becomes `REDACTED`, host included
 *  - text over 32 KB is cut at a word edge and marked `[TRUNCATED]`: a cut inside a URL (read from the first `://` of the word; it ends at the next quote, `<`, `>` or whitespace after the `/` that ends its authority) goes back to the start of that URL's scheme word; a cut elsewhere in a word keeps the text up to its last `& , ; | ( ) [ ] { }` or quote, or back to where the last URL ended (or the word started) when it has none, so the result can be shorter than 32 KB; text that is already cut is left as it is
 *  - a delimiter encoded twice in front of a scheme word (listed in an earlier review, not reproduced)
 * Keep secrets out of URL paths, span names and messages at the source.
 */

const DEFAULT_SERVICE_NAME = 'notification-service';

type SpanExporterLike = NonNullable<NodeSDKConfiguration['traceExporter']>;
type ReadableSpanLike = Parameters<SpanExporterLike['export']>[0][number];

/**
 * Query parameters whose value is scrubbed from every span.
 *
 * `token` carries the JWT in the Socket.IO handshake (`?token=`), so it must
 * never reach a trace backend. The rest are credential names (passwords, OAuth
 * tokens, API keys, authorization codes) and signed-URL parameters. This list
 * is ours: setting it on the http instrumentation replaces that library's own
 * default list, so the signed-URL names are repeated here on purpose.
 *
 * Names are not enough on their own (a secret can sit under any name), so
 * redactText also matches the shape of `Bearer`/`Basic` credentials and JWTs.
 */
export const REDACTED_QUERY_PARAMS = [
  'token',
  'sig',
  'Signature',
  'AWSAccessKeyId',
  'X-Goog-Signature',
  'X-Amz-Signature',
  'X-Amz-Credential',
  'X-Amz-Security-Token',
  'password',
  'passwd',
  'pwd',
  'secret',
  'access_token',
  'refresh_token',
  'id_token',
  'api_key',
  'apikey',
  'key',
  'code',
  'client_secret',
  'authorization',
  'auth',
  // Hyphenated spellings, which are the usual ones in headers and some APIs.
  'api-key',
  'x-api-key',
  'access-token',
  'refresh-token',
  'id-token',
  'client-secret',
  'private_key',
  'private-key',
  // Session and JWT carriers.
  'jwt',
  'session',
  'sid',
];

export const REDACTED = 'REDACTED';

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// What may precede a parameter name: the start of the text, a URL, fragment or
// list separator (`? & ; # , [ { (`), whitespace or a quote.
const PARAM_START = '(^|[?&;,#\\[{\\s"\'(])';

// A name that ENDS in a credential word, with any prefix of up to 64 name
// characters: `accessToken`, `clientSecret`, `DB_PASSWORD`, `x-auth-token`,
// `csrf_token`, `x_api_key`. The prefix is bounded, and the scan starts only at a
// separator (PARAM_START), so it stays linear. The word must END the name:
// `tokens`, `secretary` and `tokenCount` are left alone.
const SUFFIX_NAME = String.raw`[A-Za-z0-9_-]{0,64}(?:token|secret|password|passwd|apikey|api_key|api-key|credential|private_key|private-key)`;
// `code` stays in REDACTED_QUERY_PARAMS for the http instrumentation (an OAuth
// `?code=`), but not here: in free text `code=P2002` is a Prisma error code.
// Query values of a URL are redacted whatever the name (redactUrl).
const FREE_TEXT_NAMES = REDACTED_QUERY_PARAMS.filter((name) => name !== 'code');
const PARAM_NAMES = `(${SUFFIX_NAME}|${FREE_TEXT_NAMES.map(escapeRegExp).join('|')})`;

// A quoted value (the quotes are kept), or an unterminated quote up to the next
// space, so `password='hunter2` cannot leave `hunter2` behind. Three more
// shapes come first or last: a value whose quotes are escaped (\"x\", JSON
// inside a JSON string), and an array (["a","b"]), which is redacted whole. An
// array is only taken when its closing bracket is within 512 characters (a
// longer scan from every `[` would be quadratic); otherwise it runs to the next
// space.
const QUOTED_VALUE = [
  String.raw`\\"[^"]*\\"`,
  String.raw`\\["'][^\s&#"']*`,
  String.raw`"[^"]*"`,
  String.raw`'[^']*'`,
  String.raw`["'][^\s&#"']*`,
  String.raw`\[[^\]]{0,512}\]`,
  String.raw`\[[^\s\]]*`,
].join('|');

// The closing quote of a key, with its escaping backslash when the key sits in
// an escaped JSON string (\"password\":).
const KEY_QUOTE = String.raw`\\?["']`;

// `name=value`, `name='value'`, `"name"="value"`. An unquoted value runs to the
// next separator.
const PARAM_EQUALS = new RegExp(
  `${PARAM_START}${PARAM_NAMES}((?:${KEY_QUOTE})?)(=)(${QUOTED_VALUE}|[^&#\\s"')]*)`,
  'gi',
);

// The colon form reads text such as `code: 'ECONNREFUSED'`, `key: value` or
// `session: expired` in an error message, where the name is a plain word. So
// the bare `name: value` form is limited to names that are credentials
// whatever the context (SUFFIX_NAME, and `authorization` below). Any listed
// name is still redacted in a quoted JSON key, `"code": 500` or `'key': 'k'`.
const STRONG_PARAM_NAMES = `(${SUFFIX_NAME})`;

// `name: value`. An unquoted value runs to the next space, comma, semicolon or
// closing bracket. A value that starts with `//` is a URL scheme
// (`password://host`), not a value. An unquoted value that holds a space
// (`password: my secret`) loses only its first word to the match; the rest of
// it stays in the text, because a space also ends an ordinary value.
const COLON_VALUE = `(\\s*:\\s*)(?!//)(${QUOTED_VALUE}|[^\\s,;}\\])"']+)`;
const PARAM_COLON = new RegExp(`${PARAM_START}${STRONG_PARAM_NAMES}((?:${KEY_QUOTE})?)${COLON_VALUE}`, 'gi');

// `"name": value` with the closing quote of the key present (JSON, a quoted
// object literal), for every listed name.
const PARAM_COLON_QUOTED_KEY = new RegExp(`${PARAM_START}${PARAM_NAMES}(${KEY_QUOTE})${COLON_VALUE}`, 'gi');

// `Authorization` takes a scheme word and then anything (`Negotiate YII...`,
// `token ghp_x`, `Digest username="u", response="r"`, `AWS4-HMAC-SHA256
// Credential=..., Signature=...`), so its whole value goes, not its first word.
// A quoted value is taken as one. An unquoted value runs to the end of the line
// (colon form) or to `&`, `#` or a quote (equals form). This also takes the
// text after the value on the same line, which is the safe side to err on.
const AUTHORIZATION_NAME = String.raw`[A-Za-z0-9_-]{0,64}authorization`;
const AUTHORIZATION_EQUALS = new RegExp(
  `${PARAM_START}(${AUTHORIZATION_NAME})((?:${KEY_QUOTE})?)(=)(${QUOTED_VALUE}|[^\\s&#"'][^&#"'\\r\\n]*)`,
  'gi',
);
const AUTHORIZATION_COLON = new RegExp(
  `${PARAM_START}(${AUTHORIZATION_NAME})((?:${KEY_QUOTE})?)([ \\t]*:[ \\t]*)(?!//)(${QUOTED_VALUE}|[^\\s][^\\r\\n]*)`,
  'gi',
);

/** Keeps the quotes around a redacted value, so JSON and quoted text stay shaped. */
function redactParamValue(
  _match: string,
  start: string,
  name: string,
  closeQuote: string,
  operator: string,
  value: string,
): string {
  // The opening quote, with its backslash when the quotes are escaped (\").
  const open = /^\\?["']/.exec(value)?.[0] ?? '';
  let replacement: string = REDACTED;
  if (open) {
    replacement =
      value.length > open.length && value.endsWith(open)
        ? `${open}${REDACTED}${open}`
        : `${open}${REDACTED}`;
  } else if (value[0] === '[') {
    replacement = value.endsWith(']') ? `[${REDACTED}]` : `[${REDACTED}`;
  }
  return `${start}${name}${closeQuote}${operator}${replacement}`;
}

// An HTTP credential: the scheme word and the token68 that follows it. A
// `Bearer` word is always followed by a credential, so "Bearer token missing"
// is redacted too, which is the safe side to err on. A `Basic` word is only
// taken for a credential when the token looks like one (BASE64_LOOKING), so
// "Basic authentication failed" stays readable.
//
// The scheme word must start a word, but `\b` is wrong for that: after a percent
// escape (`%20Bearer`, `%22Bearer`, `%7BBearer`) the hex digit before it is a
// word character too. So the word may follow anything that is not a letter, or
// a complete `%XX`. Both lookbehinds have a fixed width.
const SCHEME_START = '(?:(?<![A-Za-z])|(?<=%[0-9a-f]{2}))';
const AUTH_SCHEME_CREDENTIAL = new RegExp(
  `${SCHEME_START}(Bearer|Basic)(\\s+)([A-Za-z0-9\\-._~+/]+=*)`,
  'gi',
);

// Three base64url segments, the first one a JWT header (`{"` is `eyJ`). The
// signature may be empty (unsecured JWT).
// A prefix is allowed (`sk_eyJ...`, `v1-eyJ...`): the header may follow `_` or
// `-` inside the first segment.
// The pattern only finds three dotted segments, at the start of a run of
// base64url characters (the lookbehind). It does not look for `eyJ` itself, so
// a failed start is never retried at every `eyJ`, `_` or `-` inside one long
// run, which made the scan quadratic. redactJwts then checks the first segment,
// and the lookahead leaves the text unconsumed so a JWT after a dot (`a.eyJ...`)
// is still found at its own start.
const JWT_CANDIDATE =
  /(?<![A-Za-z0-9_-])(?=(([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*))/g;
const JWT_HEADER_IN_SEGMENT = /(^|[_-])eyJ/;

function redactJwts(text: string): string {
  let out = '';
  let last = 0;
  for (const match of text.matchAll(JWT_CANDIDATE)) {
    const start = match.index ?? 0;
    if (start < last || !JWT_HEADER_IN_SEGMENT.test(match[2])) continue;
    out += text.slice(last, start) + REDACTED;
    last = start + match[1].length;
  }
  return last === 0 ? text : out + text.slice(last);
}

// `scheme://user:pass@host`. The password may itself contain `@`, so the
// match runs to the last `@` before the path, query or fragment. A URL with
// only a user name (no colon) is not matched.
// The lookbehind anchors the scheme at the start of its run, so a long run of
// scheme characters with no `://` is scanned once, not once per position.
const URL_USERINFO = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^\s/?#"'<>@:]*:[^\s/?#"'<>]*@/gi;

// The same credential with its space written as `%20`, `%2520` or `+`, as it
// appears inside a URL. It is redacted in place. A `Basic` value is only taken
// for a credential when it looks like base64 (BASE64_LOOKING below), so
// `/docs/Basic%20auth` and `?q=basic%20income` stay readable. A real `Basic`
// value shorter than that (a few bytes of user:password) is the one case
// this leaves; `Bearer` is always redacted.
// The token may hold `/`, `+` and `=` written as `%2F`, `%2B` and `%3D` (also
// encoded twice, `%252F`); each alternative starts with a different character,
// so the scan stays linear.
const ENCODED_AUTH_SCHEME = new RegExp(
  `${SCHEME_START}(Bearer|Basic)((?:%(?:25)*20|\\+)+)((?:[A-Za-z0-9\\-._~+/]|%(?:25)*(?:2[BF]|3D))+=*)`,
  'gi',
);

// At least 8 characters, with a digit, `+`, `/` or `=`, or a capital after the
// first character. A lone leading capital is an ordinary word (`Information`);
// base64 of text has capitals inside it (`dXNlcjpwYXNz`).
const BASE64_LOOKING = /^(?=.{8})(?:.*[0-9+/=]|.+[A-Z])/;

function redactEncodedAuthScheme(
  match: string,
  scheme: string,
  separator: string,
  token: string,
): string {
  if (scheme.toLowerCase() === 'basic' && !BASE64_LOOKING.test(token)) return match;
  return `${scheme}${separator}${REDACTED}`;
}

// Secrets that have a fixed shape are found wherever they stand, whatever name
// they sit under: AWS access key ids, GitHub tokens, Stripe keys, Slack tokens.
// A prefix and a minimum length keep ordinary words out.
const SECRET_SHAPES = [
  /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9_])(?:gh[opsu]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  /(?<![A-Za-z0-9_])(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}/g,
  /(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{8,}/g,
];

const PEM_BEGIN = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;

// A PEM or armored PGP private key block (`PGP PRIVATE KEY BLOCK`), from its BEGIN line to its END line. A block that is
// never closed runs to the end of the text (it may have been cut off). Each
// block is found with indexOf, and the text after a block is not scanned twice.
function redactPem(text: string): string {
  if (!text.includes('-----BEGIN ')) return text;
  let out = '';
  let last = 0;
  for (const match of text.matchAll(PEM_BEGIN)) {
    const start = match.index ?? 0;
    if (start < last) continue;
    let end = text.length;
    const endMarker = text.indexOf('-----END ', start + match[0].length);
    if (endMarker !== -1) {
      const close = text.indexOf('-----', endMarker + '-----END '.length);
      if (close !== -1) end = close + '-----'.length;
    }
    out += text.slice(last, start) + REDACTED;
    last = end;
  }
  return last === 0 ? text : out + text.slice(last);
}

function redactDirect(text: string, withSchemes = true): string {
  const shaped = SECRET_SHAPES.reduce(
    (current, shape) => current.replace(shape, REDACTED),
    redactPem(text),
  );
  const out = shaped.replace(URL_USERINFO, `$1${REDACTED}:${REDACTED}@`);
  const schemed = withSchemes
    ? out
        .replace(AUTH_SCHEME_CREDENTIAL, redactEncodedAuthScheme)
        .replace(ENCODED_AUTH_SCHEME, redactEncodedAuthScheme)
    : out;
  return redactJwts(schemed)
    .replace(AUTHORIZATION_EQUALS, redactParamValue)
    .replace(AUTHORIZATION_COLON, redactParamValue)
    .replace(PARAM_EQUALS, redactParamValue)
    .replace(PARAM_COLON, redactParamValue)
    .replace(PARAM_COLON_QUOTED_KEY, redactParamValue);
}

// URLs inside free text get the structural URL rule (redactUrl: every query
// value, matrix values, bare query parts, userinfo, fragment), not a name list.
// Two shapes are found: `scheme://...` and `/path?query` after a delimiter. A
// token runs to whitespace or a quote. A trailing `.,;:!)]}` is not part of it.
// Both scans are linear: the scheme must start its run of scheme characters
// (lookbehind), and the path part stops at the next delimiter, which is where the
// next candidate can start.
const TEXT_ABSOLUTE_URL = /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>\\]+/g;
// The path scan starts at each `?` and looks back, so a `/` that is not followed
// by a `?` costs nothing. The path starts at a `/` that follows whitespace, a
// quote, a bracket or `=` `:` `,` `|` (or the start of the text), holds no
// whitespace, quote, bracket, `=` or `?` (it may hold `,` `(` `)`), and is at most
// 512 characters long. A scan that read ahead from every such `/` (`:/:/:/`) took
// 512 steps per start; looking back from the `?` takes at most 513 steps per `?`,
// and a `?` already inside a URL is not looked at again.
const PATH_CHAR = /[^\s?"'<>\\={}[\]]/;
const PATH_START_AFTER = /[\s"'(\[{<=:,|]/;
const QUERY_CHAR = /[^\s"'<>\\]/;
const MAX_PATH_LENGTH = 512;
const TRAILING_PUNCTUATION = '.,;:!)]}';

// In a route template a `:` that starts a segment makes a parameter name
// (`/:proto://:host`), not a scheme, so no scheme may follow `/:` or start the
// text after a `:`. A `:` after a label (`x:https://h/p`) leaves a real scheme.
const TEMPLATE_ABSOLUTE_URL = /(?<![A-Za-z0-9+.-])(?<!\/:)(?<!^:)[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>\\]+/g;

function redactUrlToken(token: string): string {
  let end = token.length;
  while (end > 0 && TRAILING_PUNCTUATION.includes(token[end - 1])) end--;
  return `${redactUrl(token.slice(0, end))}${token.slice(end)}`;
}

// In free text a `scheme://...` token gets the same rule as a URL attribute
// (redactUrl), including the userinfo: it ends at the first `/` after the scheme,
// so an `@` later in the path or query (`/file@2x.png`, `?email=a@b.com`) is not
// userinfo. A password with a raw `/` is not found.
function redactAbsoluteUrlToken(token: string): string {
  return redactUrlToken(token);
}

function redactPathUrls(text: string): string {
  let out = '';
  let last = 0;
  let question = text.indexOf('?');
  while (question !== -1) {
    let start = -1;
    if (question + 1 < text.length && QUERY_CHAR.test(text[question + 1])) {
      const floor = Math.max(last, question - MAX_PATH_LENGTH - 1);
      let low = question;
      while (low > floor && PATH_CHAR.test(text[low - 1])) low--;
      for (let i = low; i < question; i++) {
        if (text[i] === '/' && (i === 0 || PATH_START_AFTER.test(text[i - 1]))) {
          start = i;
          break;
        }
      }
    }
    if (start === -1) {
      question = text.indexOf('?', question + 1);
      continue;
    }
    let end = question + 1;
    while (end < text.length && QUERY_CHAR.test(text[end])) end++;
    out += text.slice(last, start) + redactUrlToken(text.slice(start, end));
    last = end;
    question = text.indexOf('?', end);
  }
  return last === 0 ? text : out + text.slice(last);
}

function redactUrlsInText(text: string): string {
  return redactPathUrls(text.replace(TEXT_ABSOLUTE_URL, redactAbsoluteUrlToken));
}

/**
 * Longest text redactText looks at. Everything past it is cut off and replaced
 * by TRUNCATION_MARKER before any scrubbing, so one huge statement or message
 * cannot hold the event loop. Text that an earlier pass already cut (it ends in
 * the marker and its body fits) is left as it is, so the cap can be applied at
 * every entry point.
 */
export const MAX_TEXT_LENGTH = 32 * 1024;
export const TRUNCATION_MARKER = '[TRUNCATED]';

// A secret that stands across the cut would be left as a fragment no rule can
// match (`https://u:pass` with no `@`, two segments of a JWT, 12 characters of a
// GitHub token). So a cut that falls inside a word is not made there. A word is
// what stands between whitespace and angle brackets (WORD_BREAK). In a word that
// holds `://` the first one is a URL (its userinfo may hold quotes, brackets and
// even `://`: `https://user:pa'ss@host`). A cut inside that URL goes back to the
// start of its scheme word, so a text with no whitespace at all (minified JSON)
// keeps what stands before it. A URL that ended before the cut (at a quote after
// its authority) is kept. In the rest of the word the text is kept up to the last
// `& , ; | ( ) [ ] { }` or quote (BREAK_IN_WORD), because `k1=v1&k2=v2&k3` loses
// nothing by keeping its complete parts; with none it goes back to where the last
// URL ended, or to the start of the word.
const WORD_BREAK = /[\s<>]/;
const BREAK_IN_WORD = /[()[\]{},;&|"']/;
const SCHEME_CHAR = /[A-Za-z0-9+.-]/;
const URL_END = /[\s"<>]/;

/**
 * The text up to the cap, with a trailing partial word dropped, or null when the
 * text fits. A text that ends in TRUNCATION_MARKER and whose body fits was cut
 * by an earlier pass and also gives null: cutting text that is already cut is a
 * no-op, and never cuts into the marker. (A cut can still shorten text again
 * when the scrub that ran in between made it longer than the cap.)
 */
function cutAtCap(text: string): string | null {
  if (text.length <= MAX_TEXT_LENGTH) return null;
  const marked = text.endsWith(TRUNCATION_MARKER);
  if (marked && text.length - TRUNCATION_MARKER.length <= MAX_TEXT_LENGTH) return null;

  const body = marked ? text.slice(0, -TRUNCATION_MARKER.length) : text;
  const cut = MAX_TEXT_LENGTH;
  // The cut is at the edge of a word: nothing is split.
  if (WORD_BREAK.test(body[cut - 1]) || WORD_BREAK.test(body[cut])) return body.slice(0, cut);

  let wordStart = cut;
  while (wordStart > 0 && !WORD_BREAK.test(body[wordStart - 1])) wordStart--;
  // Read the word from its start. A URL is read from its FIRST `://` (a `://` in
  // the userinfo does not start another). The cut is inside it when no `/` ends
  // its authority before the cut, or when its path part (to the next quote, `<` or
  // `>`) runs past the cut: then the text goes back to the scheme word. A URL that
  // ended before the cut is kept, and the search goes on after it.
  let from = wordStart;
  for (;;) {
    const marker = body.indexOf('://', from);
    if (marker === -1 || marker >= cut) break;
    let schemeStart = marker;
    while (schemeStart > from && SCHEME_CHAR.test(body[schemeStart - 1])) schemeStart--;
    const authorityEnd = body.indexOf('/', marker + 3);
    if (authorityEnd === -1 || authorityEnd >= cut) return body.slice(0, schemeStart);
    let end = authorityEnd;
    while (end < cut && !URL_END.test(body[end])) end++;
    if (end >= cut) return body.slice(0, schemeStart);
    from = end;
  }
  if (BREAK_IN_WORD.test(body[cut])) return body.slice(0, cut);
  for (let end = cut; end > from; end--) {
    if (BREAK_IN_WORD.test(body[end - 1])) return body.slice(0, end);
  }
  return body.slice(0, from);
}

function capText(text: string): string {
  const cut = cutAtCap(text);
  return cut === null ? text : `${cut}${TRUNCATION_MARKER}`;
}

const PERCENT_RUN = /(?:%[0-9a-f]{2})+/gi;

/**
 * Percent-decodes every valid `%XX` run in `text`. It never throws: a run that
 * is not valid UTF-8 (decodeURIComponent throws URIError) is decoded byte by
 * byte instead, and a lone `%` is left alone.
 */
function decodeLenient(text: string): string {
  return text.replace(PERCENT_RUN, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
        String.fromCharCode(parseInt(hex, 16)),
      );
    }
  });
}

// Covers a key encoded twice (`%2574oken`).
const MAX_DECODE_ROUNDS = 3;

/**
 * True when decoding `text` reveals something redactDirect would scrub. The
 * scheme words are left out of the decoded view: `Basic%20auth` decodes to
 * `Basic auth`, which is a route or a search term and not a credential. An
 * encoded credential is already redacted in place by the direct pass
 * (ENCODED_AUTH_SCHEME).
 */
function hasSensitiveWhenDecoded(text: string): boolean {
  return redactedDecodedView(text) !== null;
}

/**
 * The decoded view of `text` with its credentials redacted, or null when the
 * decoded view holds nothing to redact. The result is the DECODED text: the
 * match is found there, and the original positions are not tracked.
 */
function redactedDecodedView(text: string): string | null {
  let view = text;
  for (let round = 0; round < MAX_DECODE_ROUNDS; round++) {
    const decoded = decodeLenient(view);
    if (decoded === view) return null;
    const redacted = redactDirect(decoded, false);
    if (redacted !== decoded) return redacted;
    view = decoded;
  }
  return null;
}

/**
 * Replaces credentials found in `text`: the user and password of a
 * `scheme://user:pass@host` URL (`scheme://REDACTED:REDACTED@host`),
 * `Bearer`/`Basic` values, JWT-shaped
 * values (whatever they are called) and the value of every sensitive
 * parameter, in the forms `name=value`, `name='value'`, `"name":"value"`,
 * `"name": value` and, for the strong names only (password, secret, token,
 * api_key, authorization and the like), `name: value`. The scheme word is kept as written (`basic x` becomes
 * `basic REDACTED`). The scheme rule runs first so that
 * `authorization=Bearer abc` loses the part after the space too. A scheme word
 * whose space is percent-encoded (`Bearer%20abc`) is redacted in place and is
 * not part of the decoded check below, so a route such as `/docs/Basic%20auth`
 * is left alone.
 *
 * A name hidden by percent-encoding (`%74oken=abc`, or a whole URL nested in
 * `?next=%2Fx%3Ftoken%3Dabc`) cannot be replaced in place, because the value
 * boundaries are not visible. When the decoded text holds a match, everything
 * after the first `?` is replaced. With no `?` in the text, the decoded text
 * is returned with the match redacted in it (the rest of the text comes out
 * decoded).
 */
export function redactText(text: string): string {
  return scrubText(text, true);
}

// `keepCasts` is false for a statement attribute: its real casts are already
// marked (CAST_MARK), and a `::` left in it is in a comment, where it is text.
function scrubText(text: string, keepCasts: boolean): string {
  const urlsDone = withMarkerKept(capText(text), redactUrlsInText);
  return withMarkerKept(capText(urlsDone), keepCasts ? withCastsKept : redactPatternsOf);
}

// The scrub runs on the text without its truncation marker, which goes back on
// the end afterwards: a rule that takes the rest of the text (the last query
// part of a URL, a value that runs to the end) must not swallow the marker.
function withMarkerKept(text: string, scrub: (body: string) => string): string {
  if (!text.endsWith(TRUNCATION_MARKER)) return scrub(text);
  return `${scrub(text.slice(0, -TRUNCATION_MARKER.length))}${TRUNCATION_MARKER}`;
}

/**
 * The pattern layer of redactText, without the URL step: credential names,
 * schemes, JWTs and the percent-decoded view. Exported so its own rules can be
 * tested on URL-shaped input, which redactText would redact structurally first.
 */
export function redactPatterns(text: string): string {
  return withMarkerKept(capText(text), withCastsKept);
}

// A message that quotes a statement (`SELECT "token"::text FROM t`) holds casts, not
// `name: value` pairs. When the text has a SQL word each `::` is swapped for a
// private-use mark while the patterns run, and put back after.
const SQL_WORD = /\b(?:SELECT|INSERT|UPDATE|DELETE|WHERE|FROM)\b/i;
const TEXT_CAST_MARK = '\uE001';
const TEXT_CAST_MARK_PATTERN = /\uE001/g;

function withCastsKept(text: string): string {
  if (!SQL_WORD.test(text)) return redactPatternsOf(text);
  const swapped = text.replace(TEXT_CAST_MARK_PATTERN, '').replace(/::/g, TEXT_CAST_MARK);
  return redactPatternsOf(swapped).replace(TEXT_CAST_MARK_PATTERN, '::');
}

function redactPatternsOf(text: string): string {
  let out = redactDirect(text);
  const decodedView = redactedDecodedView(out);
  if (decodedView === null) return out;

  const query = out.indexOf('?');
  if (query === -1) {
    // No query to cut at: keep the decoded view, with the match redacted in it.
    return hasSensitiveWhenDecoded(decodedView) ? REDACTED : decodedView;
  }
  out = `${out.slice(0, query + 1)}${REDACTED}`;
  return hasSensitiveWhenDecoded(out) ? REDACTED : out;
}

function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(redactValue);
  return value;
}

// Header attributes are redacted by an allowlist, not by credential names: a
// header that is not listed here has its whole value replaced, whatever it is
// called (`x-auth-token`, `x-csrftoken`, `set-cookie`, a custom one). These are
// the headers that carry no credential.
const SAFE_HEADERS = new Set([
  'content-type',
  'content-length',
  'accept',
  'accept-encoding',
  'user-agent',
  'host',
  'x-request-id',
  'traceparent',
  'tracestate',
  'content-encoding',
  'cache-control',
  'retry-after',
]);

// Attributes that hold one header or metadata entry per key: http headers, the
// messaging headers and the RPC headers and metadata (rpc.request.header.*,
// rpc.grpc.request.metadata.*, rpc.connect_rpc.*.metadata.*: the prefixes of the
// installed semantic conventions).
const HEADER_ATTRIBUTE =
  /^(?:http\.(?:request|response)\.header|messaging\.header|rpc\.(?:[a-z_]+\.)?(?:request|response)\.(?:header|metadata))\.(.+)$/;

/**
 * Returns whether `key` is a header attribute (`http.request.header.<name>` and
 * the like) whose header is not on the allowlist. Older semantic conventions
 * write the name with underscores (`x_api_key`), newer ones keep the dashes, so
 * both are compared in dash form and lower case.
 */
function isRedactedHeaderAttribute(key: string): boolean {
  const match = HEADER_ATTRIBUTE.exec(key);
  if (!match) return false;
  return !SAFE_HEADERS.has(match[1].toLowerCase().replace(/_/g, '-'));
}

// Header attribute values are strings or arrays of strings (one per header line).
const redactWholeValue = (value: unknown): unknown =>
  Array.isArray(value) ? value.map(() => REDACTED) : REDACTED;

// A database statement is sanitized the way the OpenTelemetry database
// conventions advise: every string literal and every numeric literal becomes
// `?`. The statement keeps its shape (tables, columns, placeholders) and loses
// every value, whatever the column is called (`SET reset_token = ? WHERE id = ?`).
// This is a single left to right scan, so it is linear. It knows: '...' with ''
// inside, E'...' with backslash escapes, $tag$...$tag$, and numbers (decimal,
// exponent, hex). Comments (line and block) are skipped, kept as text. Placeholders (`$1`, `?`, `:name`, `@p1`, `%s`), identifiers
// and "quoted" or `quoted` identifiers are kept. A literal that is not closed
// runs to the end of the statement.
const DB_STATEMENT_ATTRIBUTES = new Set(['db.statement', 'db.query.text']);
// A private-use character that stands for `::` while a statement is scrubbed.
// One already in the statement is dropped first, so it cannot turn into `::`.
const CAST_MARK = '';
const CAST_MARK_PATTERN = //g;
// Letters, digits, `_`, `$` and any non-ASCII character that is not whitespace
// (a no-break space or an ideographic space ends a word), as Postgres reads them.
const IDENTIFIER_CHAR = /[A-Za-z0-9_$]|[^\x00-\x7F\s]/;
// `$$` or `$tag$`: the tag is a Postgres identifier that cannot start with a
// digit or contain `$` (`$q1$`, `$é$`, `$_a$`).
const DOLLAR_TAG = /^\$(?:(?:[A-Za-z_]|[^\x00-\x7F\s])(?:[A-Za-z0-9_]|[^\x00-\x7F\s])*)?\$/;

function endOfString(sql: string, open: number, backslashEscapes: boolean): number {
  let i = open + 1;
  while (i < sql.length) {
    const ch = sql[i];
    if (backslashEscapes && ch === '\\') {
      i += 2;
    } else if (ch === "'") {
      if (sql[i + 1] !== "'") return i + 1;
      i += 2;
    } else {
      i++;
    }
  }
  return sql.length;
}

function sanitizeSql(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const previous = i > 0 ? sql[i - 1] : '';
    if (ch === "'") {
      const escapeString =
        (previous === 'E' || previous === 'e') && (i < 2 || !IDENTIFIER_CHAR.test(sql[i - 2]));
      if (escapeString) out = out.slice(0, -1);
      out += '?';
      i = endOfString(sql, i, escapeString);
    } else if ((ch === '-' && sql[i + 1] === '-') || (ch === '/' && sql[i + 1] === '*')) {
      // A comment: two hyphens to the end of the line, or `/* ... */`. It is kept as
      // text and not scanned, so a quote inside it opens no literal.
      const block = ch === '/';
      // A line comment ends at `\n` or `\r`. A block comment does not nest: it ends
      // at the first `*/`.
      let close = -1;
      if (block) {
        close = sql.indexOf('*/', i + 2);
      } else {
        // No slice of the rest: each comment must cost only its own length.
        let at = i + 2;
        while (at < sql.length && sql[at] !== '\n' && sql[at] !== '\r') at++;
        close = at < sql.length ? at : -1;
      }
      const end = close === -1 ? sql.length : close + (block ? 2 : 0);
      out += sql.slice(i, end);
      i = end;
    } else if (ch === '"' || ch === '`') {
      const close = sql.indexOf(ch, i + 1);
      const end = close === -1 ? sql.length : close + 1;
      out += sql.slice(i, end);
      i = end;
    } else if (ch === '$' && !IDENTIFIER_CHAR.test(previous) && DOLLAR_TAG.test(sql.slice(i, i + 66))) {
      const tag = DOLLAR_TAG.exec(sql.slice(i, i + 66))![0];
      const close = sql.indexOf(tag, i + tag.length);
      out += '?';
      i = close === -1 ? sql.length : close + tag.length;
    } else if (ch === ':' && sql[i + 1] === ':') {
      out += CAST_MARK;
      i += 2;
    } else if (ch >= '0' && ch <= '9' && !IDENTIFIER_CHAR.test(previous)) {
      let end = i + 1;
      while (end < sql.length && /[A-Za-z0-9_.]/.test(sql[end])) end++;
      out += '?';
      i = end;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

// URLs are redacted by their structure, not by credential names: every query
// value is replaced and the names stay, so a secret under a name nobody listed
// (`?accessToken=`, `?x=`) cannot get through. The userinfo and the fragment
// go too, and so do matrix parameter values (`;jsessionid=`) and query parts
// with no `=`. Path segments stay.
const URL_ATTRIBUTES = new Set([
  'url.full',
  'url.original',
  'url.path',
  'http.url',
  'http.target',
  'http.request.url',
]);
const QUERY_ATTRIBUTES = new Set(['url.query', 'http.query']);
const FRAGMENT_ATTRIBUTES = new Set(['url.fragment']);

// A value that is a URL or a path with a query: no whitespace, and either a
// scheme or a leading slash.
const URL_WITH_QUERY = /^(?:[a-z][a-z0-9+.-]*:\/\/|\/)[^\s?]*\?[^\s]*$/i;
const URL_AUTHORITY_START = /^(?:([a-z][a-z0-9+.-]*):)?\/\//i;

// Query names whose value is paging or sorting, not data. The value is kept only
// when it has the expected shape (digits, or a short list of plain words), so a
// secret sent under one of these names is still replaced.
const NUMERIC_QUERY_NAMES = new Set([
  'page',
  'limit',
  'offset',
  'per_page',
  'page_size',
  'pagesize',
  'skip',
  'take',
  'size',
]);
const WORD_QUERY_NAMES = new Set(['sort', 'order', 'orderby']);

// A route template (`/files/:name?/x`) is not a URL: its `?` marks an optional
// parameter. It gets the credential rules and the rule for an absolute URL inside
// it (`/proxy/https://h/x?a=1`), but not the rule for a path with a query.
const TEMPLATE_ATTRIBUTES = new Set(['http.route', 'url.template']);

function keepsQueryValue(name: string, value: string): boolean {
  const lower = name.toLowerCase();
  if (NUMERIC_QUERY_NAMES.has(lower)) return /^\d{1,9}$/.test(value);
  if (WORD_QUERY_NAMES.has(lower)) return value === '' || isSortValue(value);
  return false;
}

// A sort or order value: up to 32 characters, words that start with a letter (then
// letters, digits and `_`: `score_v2_desc`) joined by `, . : + -`, `%20`, `%2C`,
// `%3A` or `%2B`. Another `%` is not allowed, a run of 8 hex digits is not (a hash),
// and neither are more than 2 digits in all (a token has more), not counting the
// digits of an allowed escape.
function isSortValue(value: string): boolean {
  // The digits of an allowed escape (`%20`) are not data: count on the decoded form.
  const plain = value.replace(/%20|%2C|%3A|%2B/gi, ',');
  if (value.length > 32 || /[0-9a-f]{8}/i.test(plain) || (plain.match(/[0-9]/g) ?? []).length > 2) {
    return false;
  }
  const words = value.split(/%20|%2C|%3A|%2B|[,.:+-]/i).filter((word) => word !== '');
  return words.length > 0 && words.every((word) => /^[A-Za-z][A-Za-z0-9_]*$/.test(word));
}

// An empty value keeps its name only when the name is a short plain word
// (`q=`, `flag=`, `filter[0]=`): at most 8 characters before any `[...]`, not
// base64 looking; inside the brackets only digits or a short lowercase word. Anything else could be a token followed by its padding.
const PLAIN_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,7}$/;
const INDEXED_NAME = /^[A-Za-z][A-Za-z0-9_]{0,7}\[(?:[0-9]{1,6}|[a-z_]{0,7})\]$/;
function keepsEmptyName(name: string): boolean {
  const base = name.includes('[') ? name.slice(0, name.indexOf('[')) : name;
  return (INDEXED_NAME.test(name) || PLAIN_NAME.test(name)) && !BASE64_LOOKING.test(base);
}

// Every `name=value` part loses its value (names stay), except the paging names
// above. A part with no `=` is a token on its own (`/verify?9f86d0...`), so it is
// replaced whole. So is a part with only `=` after its first one (`dGVzdA==`):
// that is a base64 token and its padding, not a name and a value. A part with
// nothing after its `=` keeps its name only when it is a short plain word
// (keepsEmptyName). `&` and `;` both separate parts.
function redactQueryString(query: string): string {
  return query
    .split(/([&;])/)
    .map((part, index) => {
      if (index % 2 === 1 || part === '') return part;
      const equals = part.indexOf('=');
      if (equals === -1) return REDACTED;
      const name = part.slice(0, equals);
      const value = part.slice(equals + 1);
      if (/^=+$/.test(value)) return REDACTED;
      if (value === '') return keepsEmptyName(name) ? part : REDACTED;
      return keepsQueryValue(name, value) ? part : `${name}=${REDACTED}`;
    })
    .join('');
}

// `;name=value` in a path segment (`/x;jsessionid=A1`). The names stay.
function redactMatrixParams(path: string): string {
  return path.replace(/;([^;/=?#]*)=[^;/?#]*/g, `;$1=${REDACTED}`);
}

// The host part runs from `scheme://` (or a leading `//`) to the first `/`, or to
// the end. The userinfo is what stands before the last `@` in it. A `?` or `#`
// before that `@` makes the URL ambiguous: it is either a raw `?` or `#` in a
// password, or a query that holds an `@` (`https://h?e=a@b.com`). Then the whole
// host part becomes REDACTED (the host is lost, nothing of a password is left) and
// the rest is kept from the first `/`. A `file:` URL has no userinfo here: `@` in
// its path is a scoped package.
function redactAuthority(url: string): string {
  const start = URL_AUTHORITY_START.exec(url);
  if (!start || start[1]?.toLowerCase() === 'file') return url;
  const from = start[0].length;
  const slash = url.indexOf('/', from);
  const end = slash === -1 ? url.length : slash;
  const hostPart = url.slice(from, end);
  const at = hostPart.lastIndexOf('@');
  if (at === -1) return url;
  const userinfo = hostPart.slice(0, at);
  if (/[?#]/.test(userinfo)) return `${start[0]}${REDACTED}${url.slice(end)}`;
  const replacement = userinfo.includes(':') ? `${REDACTED}:${REDACTED}` : REDACTED;
  return `${start[0]}${replacement}${url.slice(from + at)}`;
}

function redactUrl(rawUrl: string): string {
  const url = redactAuthority(rawUrl);
  const hash = url.indexOf('#');
  const head = hash === -1 ? url : url.slice(0, hash);
  let fragment = '';
  if (hash !== -1) fragment = hash === url.length - 1 ? '#' : `#${REDACTED}`;

  const question = head.indexOf('?');
  const base = redactMatrixParams(question === -1 ? head : head.slice(0, question));
  const query = question === -1 ? '' : `?${redactQueryString(head.slice(question + 1))}`;
  return `${base}${query}${fragment}`;
}

function redactAttributeString(key: string, input: string): string {
  // The structural rules run on the text up to the cap. The marker goes on after
  // them: inside an open literal or a query value it would be swallowed.
  const cut = cutAtCap(input);
  const value = cut ?? input;
  const marked = (text: string) => (cut === null ? text : `${text}${TRUNCATION_MARKER}`);
  if (DB_STATEMENT_ATTRIBUTES.has(key)) {
    // In a statement `::` is a cast (`"token"::text`), not a name: value pair. The
    // sanitiser swaps each one for CAST_MARK so the free-text rules do not read it
    // as a colon; the marks go back to `::` afterwards.
    const swapped = sanitizeSql(value.replace(CAST_MARK_PATTERN, ''));
    return scrubText(marked(swapped), false).replace(CAST_MARK_PATTERN, '::');
  }
  if (QUERY_ATTRIBUTES.has(key)) {
    const lead = value.startsWith('?') ? '?' : '';
    return redactText(marked(`${lead}${redactQueryString(value.slice(lead.length))}`));
  }
  if (FRAGMENT_ATTRIBUTES.has(key)) return value === '' ? value : REDACTED;
  if (TEMPLATE_ATTRIBUTES.has(key)) {
    return redactPatterns(marked(value.replace(TEMPLATE_ABSOLUTE_URL, redactAbsoluteUrlToken)));
  }
  if (URL_ATTRIBUTES.has(key) || URL_WITH_QUERY.test(value)) return redactText(marked(redactUrl(value)));
  return redactText(marked(value));
}

function redactAttributeValue(key: string, value: unknown): unknown {
  if (typeof value === 'string') return redactAttributeString(key, value);
  if (Array.isArray(value)) return value.map((item) => redactAttributeValue(key, item));
  return value;
}

// An attribute is named after what it holds. When the last dot-segment of its
// key ends in a credential word (`login.password`, `db.query.parameter.token`,
// `user.accessToken`, `req.cookie`), the whole value goes, whatever it looks like.
const CREDENTIAL_KEY_WORDS = [
  'token',
  'secret',
  'password',
  'passwd',
  'apikey',
  'api_key',
  'api-key',
  'credential',
  'private_key',
  'private-key',
  'authorization',
  'cookie',
];

function isCredentialKey(key: string): boolean {
  const last = key.slice(key.lastIndexOf('.') + 1).toLowerCase();
  return CREDENTIAL_KEY_WORDS.some((word) => last.endsWith(word));
}

function redactAttributes(attributes: Record<string, unknown> | undefined): void {
  if (!attributes) return;
  for (const key of Object.keys(attributes)) {
    attributes[key] = isRedactedHeaderAttribute(key) || isCredentialKey(key)
      ? redactWholeValue(attributes[key])
      : redactAttributeValue(key, attributes[key]);
  }
}

// What a span shows when its redaction failed.
export const REDACTION_FAILED = 'redaction-failed';

// ExportResultCode values from @opentelemetry/core, which is not a direct
// dependency of this service.
const EXPORT_SUCCESS = 0;
const EXPORT_FAILED = 1;

const COMMAND_ATTRIBUTES = ['process.command', 'process.command_args', 'process.command_line'];

/**
 * Keeps the executable and the script path of a command line and replaces
 * everything after them with one REDACTED. The arguments are not inspected: a
 * secret can sit under any flag name, in `--x=v`, `--x v`, `-xv` or an
 * environment style `NAME=value`, so what follows the script is dropped by
 * position. The node flags of this process (process.execArgv) sit between the
 * executable and the script: their names are kept, their `=value` and separate
 * arguments are dropped. The script is the token after them, kept only when it is
 * not a flag; with a flag in its place nothing but the executable and the node
 * flag names are kept.
 */
function redactCommandTokens(tokens: unknown[]): unknown[] {
  if (tokens.length === 0) return tokens;
  const scrub = (token: unknown) => (typeof token === 'string' ? redactText(token) : token);

  // The SDK writes [argv0, ...process.execArgv, ...argv.slice(1)], so the script
  // follows the node flags of this process. They count only when the command
  // really starts with them.
  const execArgv = process.execArgv;
  const hasFlags =
    execArgv.length > 0 && execArgv.every((flag, index) => tokens[index + 1] === flag);
  const flags = hasFlags ? execArgv : [];

  const kept: unknown[] = [tokens[0]];
  let dropped = 0;
  for (const flag of flags) {
    // `--inspect=host:port` keeps its name; the argument of a flag is dropped.
    if (flag.startsWith('-')) kept.push(flag.split('=')[0]);
    else dropped++;
  }
  const script = tokens[1 + flags.length];
  const keepScript = typeof script === 'string' && !script.startsWith('-');
  if (keepScript) kept.push(script);
  dropped += tokens.length - (1 + flags.length) - (keepScript ? 1 : 0);
  return [...kept.map(scrub), ...(dropped > 0 ? [REDACTED] : [])];
}

// A quoted token (an executable path with a space in it) or a run of non-space
// characters.
const COMMAND_TOKEN = /"[^"]*"|\S+/g;

function redactCommandAttribute(value: unknown): unknown {
  if (Array.isArray(value)) return redactCommandTokens(value);
  if (typeof value === 'string') return redactCommandTokens(value.match(COMMAND_TOKEN) ?? []).join(' ');
  return value;
}

type ResourceLike = { attributes: Record<string, unknown> };

// One scrubbed view per resource: all spans of a process share one resource, and
// the OTLP encoder groups spans by resource identity.
const resourceViews = new WeakMap<object, ResourceLike>();

/**
 * Returns `resource`, or a view of it whose process.command_args and
 * process.command_line are scrubbed. The SDK's Resource exposes `attributes`
 * as a getter with no setter, and its raw list is private, so the original
 * cannot be edited in place. The view inherits everything from the original
 * (Object.create) and only shadows `attributes` and `getRawAttributes`; the
 * span's own `resource` field is a plain property and can be pointed at it.
 */
function scrubbedResource<T extends ResourceLike>(resource: T): T {
  if (!resource || typeof resource !== 'object') return resource;
  const cached = resourceViews.get(resource);
  if (cached) return cached as T;

  const original = resource.attributes ?? {};
  const scrubbed: Record<string, unknown> = { ...original };
  let changed = false;
  for (const key of Object.keys(scrubbed)) {
    let next = scrubbed[key];
    if (isCredentialKey(key)) next = redactWholeValue(next);
    else if (COMMAND_ATTRIBUTES.includes(key)) next = redactCommandAttribute(next);
    else next = redactValue(next);
    if (JSON.stringify(next) !== JSON.stringify(scrubbed[key])) {
      scrubbed[key] = next;
      changed = true;
    }
  }

  const view = changed
    ? (Object.create(resource, {
        attributes: { value: scrubbed, enumerable: true },
        getRawAttributes: { value: () => Object.entries(scrubbed) },
      }) as T)
    : resource;
  resourceViews.set(resource, view);
  return view;
}

type MutableSpan = {
  name: string;
  attributes?: Record<string, unknown>;
  events?: { name: string; attributes?: Record<string, unknown> }[];
  links?: { attributes?: Record<string, unknown> }[];
  status?: { message?: string };
  resource?: ResourceLike;
};

/**
 * Scrubs one finished span in place: its name, every string attribute, event
 * names and attributes (exception messages and stack traces live there), link
 * attributes, the status message and the resource's command line. The http
 * instrumentation redacts only its own attributes; other instrumentations
 * (nestjs-core request spans, undici) copy the raw URL, so this runs on
 * everything that leaves the process.
 */
export function redactSpan(span: ReadableSpanLike): void {
  const mutable = span as unknown as MutableSpan;

  mutable.name = redactText(mutable.name);
  redactAttributes(mutable.attributes);
  for (const event of mutable.events ?? []) {
    event.name = redactText(event.name);
    redactAttributes(event.attributes);
  }
  for (const link of mutable.links ?? []) {
    redactAttributes(link.attributes);
  }
  if (mutable.status?.message) {
    mutable.status.message = redactText(mutable.status.message);
  }
  if (mutable.resource) {
    mutable.resource = scrubbedResource(mutable.resource);
  }
}

/** Overwrites every attribute value; falls back to deleting the key. */
function blankAttributes(attributes: Record<string, unknown> | undefined): boolean {
  if (!attributes) return true;
  try {
    for (const key of Object.keys(attributes)) {
      try {
        attributes[key] = REDACTION_FAILED;
      } catch {
        delete attributes[key];
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Last resort for a span whose redaction threw: the name, every attribute (also
 * on events and links), the status message and the resource attributes become
 * `redaction-failed`. Returns false when even that failed, so the caller drops
 * the span rather than export something unscrubbed.
 */
function blankSpan(span: ReadableSpanLike): boolean {
  try {
    const mutable = span as unknown as MutableSpan;
    mutable.name = REDACTION_FAILED;
    let ok = blankAttributes(mutable.attributes);
    for (const event of mutable.events ?? []) {
      event.name = REDACTION_FAILED;
      ok = blankAttributes(event.attributes) && ok;
    }
    for (const link of mutable.links ?? []) {
      ok = blankAttributes(link.attributes) && ok;
    }
    if (mutable.status?.message) mutable.status.message = REDACTION_FAILED;
    if (mutable.resource) {
      mutable.resource = Object.create(mutable.resource, {
        attributes: { value: {}, enumerable: true },
        getRawAttributes: { value: () => [] },
      });
    }
    return ok;
  } catch {
    return false;
  }
}

/**
 * Wraps the real exporter so every span is scrubbed on its way out. It is the
 * last step before the network, so no instrumentation can bypass it.
 *
 * A span whose redaction throws is blanked (see blankSpan) and the rest of the
 * batch is still exported; if it cannot even be blanked it is dropped.
 * `resultCallback` is always called, exactly once.
 */
export class RedactingSpanExporter implements SpanExporterLike {
  constructor(private readonly inner: SpanExporterLike) {}

  export(
    spans: Parameters<SpanExporterLike['export']>[0],
    resultCallback: Parameters<SpanExporterLike['export']>[1],
  ): void {
    let called = false;
    const done: typeof resultCallback = (result) => {
      if (called) return;
      called = true;
      resultCallback(result);
    };

    const kept: typeof spans = [];
    let blanked = 0;
    let dropped = 0;
    for (const span of spans) {
      try {
        redactSpan(span);
        kept.push(span);
      } catch {
        if (blankSpan(span)) {
          blanked++;
          kept.push(span);
        } else {
          dropped++;
        }
      }
    }
    if (blanked || dropped) {
      // Counts only: the failed span's content is what we could not scrub.
      console.error(
        `Span redaction failed: ${blanked} span(s) blanked, ${dropped} dropped`,
      );
    }

    if (spans.length > 0 && kept.length === 0) {
      done({ code: EXPORT_SUCCESS });
      return;
    }
    try {
      this.inner.export(kept, done);
    } catch (error) {
      done({ code: EXPORT_FAILED, error: error as Error });
    }
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush ? this.inner.forceFlush() : Promise.resolve();
  }
}

/** Upper bound on flushing spans at exit, so a hung exporter cannot block it. */
export const SHUTDOWN_TIMEOUT_MS = 5000;

/** Upper bound on closing the application (HTTP server, Kafka, Prisma). */
export const APP_CLOSE_TIMEOUT_MS = 10000;

export function createInstrumentations(): ReturnType<typeof getNodeAutoInstrumentations> {
  return getNodeAutoInstrumentations({
    // Filesystem, DNS and socket spans drown out the request spans.
    '@opentelemetry/instrumentation-fs': { enabled: false },
    '@opentelemetry/instrumentation-dns': { enabled: false },
    '@opentelemetry/instrumentation-net': { enabled: false },
    '@opentelemetry/instrumentation-http': {
      // Outgoing (client) and incoming (server) spans are configured separately.
      redactedQueryParams: REDACTED_QUERY_PARAMS,
      redactedQueryParamsServer: REDACTED_QUERY_PARAMS,
    },
  });
}

export type ShutdownHook = () => Promise<unknown> | unknown;

const shutdownHooks: ShutdownHook[] = [];

/**
 * Registers work to finish before spans are flushed and the process exits,
 * typically `() => app.close()` so Nest runs its onModuleDestroy hooks
 * (Prisma, Kafka) first. Call it from main.ts once the app exists.
 */
export function onShutdown(hook: ShutdownHook): void {
  shutdownHooks.push(hook);
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

const SIGNALS = ['SIGTERM', 'SIGINT'] as const;
type ShutdownSignal = (typeof SIGNALS)[number];

/**
 * Handles SIGTERM and SIGINT in this order:
 *  1. run the registered hooks (close the Nest app), bounded by
 *     APP_CLOSE_TIMEOUT_MS;
 *  2. flush buffered spans, bounded by SHUTDOWN_TIMEOUT_MS, so a collector
 *     that is down cannot block the exit;
 *  3. exit with 128 plus the signal number (143 for SIGTERM, 130 for SIGINT),
 *     the convention for a process ended by a signal, or 1 when closing the
 *     app failed or timed out. A failed span flush never changes the code.
 *
 * `sdk` is undefined when tracing is off; the hooks still run.
 *
 * What a signal covers depends on when it arrives, because main.ts calls
 * onShutdown() right after NestFactory.create() returns (the hook needs the app):
 *
 *  - During NestFactory.create(), which builds the providers (constructors and
 *    async factory providers) but runs no onModuleInit: no hook exists yet, so
 *    spans are flushed and the process exits 143 or 130 without any
 *    onModuleDestroy. Nest cannot abort create() and closing a half-built app is
 *    not safe, so this is accepted; it lasts only the first moments of a start.
 *  - After create() returns, which includes everything that follows it:
 *    app.listen() or app.init() (onModuleInit, for example Prisma connecting)
 *    and connectMicroservice() plus startAllMicroservices() (Kafka connecting):
 *    the hook is registered, so app.close() runs. A pending onModuleInit does
 *    not make close() wait: Nest runs onModuleDestroy at once and close()
 *    resolves, so the exit code is 143 or 130 (pinned by a spec below). What is
 *    not pinned is a transport that is still connecting: if its disconnect waits
 *    for the connect to finish, close() can run into APP_CLOSE_TIMEOUT_MS and the
 *    exit code becomes 1 instead of 143. That was not tested against a real
 *    Kafka broker.
 *
 * The listeners stay installed (`on`, not `once`) and the `shuttingDown` guard
 * ignores repeats. With `once`, a second identical signal (an impatient
 * Ctrl+C, or an orchestrator that re-sends SIGTERM) would find no listener, hit
 * Node's default action and kill the process before the close and the flush.
 */
export function registerShutdown(
  sdk: { shutdown(): Promise<void> } | undefined,
  proc: {
    on(signal: ShutdownSignal, listener: () => void): unknown;
    exit(code?: number): unknown;
  } = process,
  timeoutMs: number = SHUTDOWN_TIMEOUT_MS,
  hooks: ShutdownHook[] = shutdownHooks,
  appCloseTimeoutMs: number = APP_CLOSE_TIMEOUT_MS,
): void {
  let shuttingDown = false;

  const handle = async (signal: ShutdownSignal) => {
    if (shuttingDown) return;
    shuttingDown = true;

    let code: number = 128 + osConstants.signals[signal];

    try {
      await withTimeout(
        (async () => {
          for (const hook of hooks) await hook();
        })(),
        appCloseTimeoutMs,
      );
    } catch (err) {
      console.error('Application shutdown failed', err);
      code = 1;
    }

    if (sdk) {
      try {
        await withTimeout(sdk.shutdown(), timeoutMs);
      } catch (err) {
        console.error('OpenTelemetry shutdown failed', err);
      }
    }

    proc.exit(code);
  };

  for (const signal of SIGNALS) {
    proc.on(signal, () => void handle(signal));
  }
}

/**
 * Starts OpenTelemetry tracing when OTEL_EXPORTER_OTLP_ENDPOINT is set.
 * Without it this is a no-op, so local runs and unit tests are unaffected.
 *
 * Must run before the application modules load (see tracing-init.ts), so the
 * http, express, nestjs-core, ioredis and kafkajs instrumentations can patch
 * them.
 *
 * `overrides` lets tests swap the exporter for an in-memory one and pass a
 * fake environment.
 */
export function startTracing(
  overrides: Partial<NodeSDKConfiguration> = {},
  env: NodeJS.ProcessEnv = process.env,
): NodeSDK | undefined {
  if (!env.OTEL_EXPORTER_OTLP_ENDPOINT) {
    return undefined;
  }

  const sdk = new NodeSDK({
    serviceName: env.OTEL_SERVICE_NAME || DEFAULT_SERVICE_NAME,
    // The exporter reads OTEL_EXPORTER_OTLP_ENDPOINT itself and appends /v1/traces.
    // `overrides.spanProcessors` is a test-only hook (the trace-context specs use
    // it to capture spans in memory). A caller that passes it replaces the
    // exporter, so those spans skip RedactingSpanExporter. Production code
    // (tracing-init.ts) calls startTracing() with no overrides and always gets
    // the wrapped exporter; the "exporter wiring" specs fail if that changes.
    traceExporter: overrides.spanProcessors
      ? undefined
      : new RedactingSpanExporter(new OTLPTraceExporter()),
    instrumentations: [createInstrumentations()],
    ...overrides,
  });
  sdk.start();

  return sdk;
}
