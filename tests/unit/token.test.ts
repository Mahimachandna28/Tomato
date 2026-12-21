import { describe, expect, it } from 'vitest';
import { signAccessToken, verifyAccessToken } from '../../src/modules/auth/token.service';
import { AppError } from '../../src/common/errors/app-error';

describe('token service', () => {
  const ctx = {
    userId: '6f1c1b0e-6a2e-4f7c-9a59-6f3b3d1f0c11',
    role: 'rider' as const,
    actorId: '0b4a1c62-2b9a-4f61-8f0e-0b6f2fd7a8d2',
  };

  it('round-trips claims', () => {
    const { token } = signAccessToken(ctx);
    expect(verifyAccessToken(token)).toEqual(ctx);
  });

  it('non-admin tokens must carry an actor id', () => {
    const { token } = signAccessToken({ userId: ctx.userId, role: 'customer' });
    expect(() => verifyAccessToken(token)).toThrow(AppError);
  });

  it('rejects tampered tokens', () => {
    const { token } = signAccessToken(ctx);
    const [h, p, s] = token.split('.');
    const payload = JSON.parse(Buffer.from(p!, 'base64url').toString());
    payload.role = 'admin';
    const tampered = `${h}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${s}`;
    expect(() => verifyAccessToken(tampered)).toThrow(/Invalid authentication token/);
  });
});
