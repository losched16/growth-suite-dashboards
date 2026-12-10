import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFrameAncestors, buildFrameAncestors, NO_FRAMING } from './frame-ancestors.ts';

test('default is self only — no https: wildcard', () => {
  assert.equal(parseFrameAncestors(undefined, undefined).directive, "frame-ancestors 'self';");
  assert.equal(parseFrameAncestors('', '  ').directive, "frame-ancestors 'self';");
});
test('exact origins and single wildcard subdomains are accepted, deduped and lowercased', () => {
  const r = parseFrameAncestors('https://app.growthsuite.com, https://*.growthsuite.com', 'HTTPS://APP.GrowthSuite.com');
  assert.deepEqual(r.accepted, ['https://app.growthsuite.com', 'https://*.growthsuite.com']);
  assert.equal(r.directive, "frame-ancestors 'self' https://app.growthsuite.com https://*.growthsuite.com;");
});
test('dangerous / malformed entries are dropped, never passed through', () => {
  const bad = ['*', 'https:', 'http:', 'data:', 'http://app.growthsuite.com', 'https://*', 'https://*.com.', 'https://app.growthsuite.com/path', 'https://evil.com;script-src *', "'none'", 'https://localhost', 'javascript:alert(1)'];
  const r = parseFrameAncestors(bad.join(' '));
  assert.deepEqual(r.accepted, []);
  assert.equal(r.directive, "frame-ancestors 'self';");
  assert.ok(r.rejected.length >= bad.length && r.rejected.includes('*') && r.rejected.includes('https:'), 'every bad token reported');
});
test('ports are allowed for exact hosts; operator surfaces use none', () => {
  assert.equal(parseFrameAncestors('https://host.example.com:8443').accepted[0], 'https://host.example.com:8443');
  assert.equal(NO_FRAMING, "frame-ancestors 'none';");
});

test('omitSelf drops only the self token and never widens the policy', () => {
  assert.equal(buildFrameAncestors(true, 'https://app.votel.ai').directive, 'frame-ancestors https://app.votel.ai;');
  assert.equal(buildFrameAncestors(false, 'https://app.votel.ai').directive, "frame-ancestors 'self' https://app.votel.ai;");
  // no valid origin (unset or only bad tokens) -> 'none', not empty / unrestricted
  assert.equal(buildFrameAncestors(true, undefined).directive, NO_FRAMING);
  assert.equal(buildFrameAncestors(true, '* https: http://x.example.com').directive, NO_FRAMING);
});
