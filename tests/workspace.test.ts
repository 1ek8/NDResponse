import { describe, expect, it } from 'vitest';
import { APP_NAME } from '../src/server.js';

describe('workspace', () => {
  it('exposes the project name', () => {
    expect(APP_NAME).toBe('NDResponse');
  });
});
