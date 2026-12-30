import { describe, it, expect } from 'vitest';
import { isAutomatedVisit } from '../lib/funnel-events';

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36';

describe('isAutomatedVisit', () => {
  it('leaves an ordinary browser untagged', () => expect(isAutomatedVisit(CHROME, false)).toBe(false));
  it('tags webdriver, crawlers, headless and missing agents', () => {
    expect(isAutomatedVisit(CHROME, true)).toBe(true);
    expect(isAutomatedVisit('Mozilla/5.0 (compatible; Googlebot/2.1)', false)).toBe(true);
    expect(isAutomatedVisit('Mozilla/5.0 HeadlessChrome/141.0', false)).toBe(true);
    expect(isAutomatedVisit('meta-externalagent/1.1', false)).toBe(true);
    expect(isAutomatedVisit(undefined, false)).toBe(true);
  });
});
