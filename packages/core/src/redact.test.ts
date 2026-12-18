import { describe, expect, it } from 'vitest';
import { redactUrlCredentials } from './redact.js';

describe('redactUrlCredentials', () => {
  it('redacts URL userinfo and password fields while keeping the host', () => {
    expect(redactUrlCredentials('postgres://user:password@db.example.com:5432/yapa'))
      .toBe('postgres://***@db.example.com:5432/yapa');
    expect(redactUrlCredentials('https://user:password@host/path'))
      .toBe('https://***@host/path');
    expect(redactUrlCredentials('https://example.com/path')).toBe('https://example.com/path');
    expect(redactUrlCredentials('connect postgres://host/db?password=s3cret&sslmode=require'))
      .toBe('connect postgres://host/db?password=***&sslmode=require');
    expect(redactUrlCredentials('host=db user=alice password=s3cret dbname=yapa'))
      .toBe('host=db user=alice password=*** dbname=yapa');
  });

  it('redacts schemeless credential fragments and keeps ordinary hosts intact', () => {
    expect(redactUrlCredentials('connect user:password@db.example.com:5432/yapa'))
      .toBe('connect ***@db.example.com:5432/yapa');
    expect(redactUrlCredentials('user:p@host/db')).toBe('***@host/db');
    expect(redactUrlCredentials('alice@example.com')).toBe('alice@example.com');
    expect(redactUrlCredentials('https://host/path')).toBe('https://host/path');
  });

  it('redacts property-style password fields and leaves ordinary password prose alone', () => {
    expect(redactUrlCredentials('connect to host postgres u password p'))
      .toBe('connect to host postgres u password ***');
    expect(redactUrlCredentials('{"user":"u","password":"s3cret"}'))
      .toBe('{"user":"u","password":***}');
    expect(redactUrlCredentials("password: 'p'")).toBe('password: ***');
    expect(redactUrlCredentials('password authentication failed for user "u"'))
      .toBe('password authentication failed for user "u"');
  });
});
