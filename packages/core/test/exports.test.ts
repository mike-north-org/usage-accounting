/** Each public source entry can be loaded independently. */
import { expect, it } from 'vitest';
import * as core from '../src/index.js';
import * as pricing from '../src/pricing/index.js';
import * as funding from '../src/funding/index.js';
import * as testing from '../src/testing/index.js';
it('loads the entry points', () => {
  expect([core, pricing, funding, testing]).toHaveLength(4);
});
