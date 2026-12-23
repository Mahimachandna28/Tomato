import request from 'supertest';
import jwt from 'jsonwebtoken';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { resetState } from '../helpers/db';

const app = createApp();

describe('authentication and roles', () => {
  beforeEach(resetState);

  it('registers each self-service role and returns a usable JWT', async () => {
    const cases = [
      { role: 'customer', name: 'Asha', lat: 28.6, lng: 77.2 },
      { role: 'restaurant', name: 'Dosa Hut', lat: 28.61, lng: 77.21 },
      { role: 'rider', name: 'Ravi', capacity: 2 },
    ];
    for (const c of cases) {
      const res = await request(app)
        .post('/api/auth/register')
        .send({ ...c, email: `${c.role}@x.io`, password: 'Sup3rSecret!' });
      expect(res.status).toBe(201);
      expect(res.body.token).toBeTypeOf('string');
      expect(res.body.user.role).toBe(c.role);
      expect(res.body.user.actor_id).toBeTypeOf('string');
      expect(res.body.user).not.toHaveProperty('passwordHash');

      const me = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${res.body.token}`);
      expect(me.status).toBe(200);
      expect(me.body.user.email).toBe(`${c.role}@x.io`);
    }
  });

  it('rejects admin self-registration and invalid input with VALIDATION_ERROR', async () => {
    const admin = await request(app)
      .post('/api/auth/register')
      .send({ role: 'admin', email: 'a@x.io', password: 'Sup3rSecret!', name: 'A' });
    expect(admin.status).toBe(400);
    expect(admin.body).toMatchObject({ success: false, error: { code: 'VALIDATION_ERROR' } });

    for (const role of ['user', 'Customer', 'RIDER', undefined]) {
      const res = await request(app)
        .post('/api/auth/register')
        .send({ role, email: `bad-role-${String(role)}@x.io`, password: 'Sup3rSecret!', name: 'M' });
      expect(res.status, String(role)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }

    const bad = await request(app).post('/api/auth/register').send({ role: 'customer', email: 'nope', password: '1' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_ERROR');
    expect(bad.body.error.message).toBeTypeOf('string');
  });

  it('rejects duplicate emails', async () => {
    const body = { role: 'customer', email: 'dup@x.io', password: 'Sup3rSecret!', name: 'D' };
    expect((await request(app).post('/api/auth/register').send(body)).status).toBe(201);
    const res = await request(app).post('/api/auth/register').send(body);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EMAIL_TAKEN');
  });

  it('logs in with bcrypt-verified credentials', async () => {
    await request(app)
      .post('/api/auth/register')
      .send({ role: 'customer', email: 'log@x.io', password: 'Sup3rSecret!', name: 'L' });
    const ok = await request(app).post('/api/auth/login').send({ email: 'log@x.io', password: 'Sup3rSecret!' });
    expect(ok.status).toBe(200);
    expect(ok.body.token).toBeTypeOf('string');

    const wrong = await request(app).post('/api/auth/login').send({ email: 'log@x.io', password: 'wrong-password' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');

    const unknown = await request(app).post('/api/auth/login').send({ email: 'ghost@x.io', password: 'whatever1' });
    expect(unknown.status).toBe(401);
    expect(unknown.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('rejects missing, malformed, forged and expired tokens', async () => {
    expect((await request(app).get('/api/auth/me')).body.error.code).toBe('UNAUTHORIZED');
    const malformed = await request(app).get('/api/auth/me').set('Authorization', 'Token abc');
    expect(malformed.status).toBe(401);

    const forged = jwt.sign({ role: 'admin' }, 'not-the-secret-not-the-secret-not-the-secret', {
      subject: '00000000-0000-0000-0000-000000000000',
      issuer: 'tomato-live',
    });
    const f = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${forged}`);
    expect(f.status).toBe(401);
    expect(f.body.error.code).toBe('INVALID_TOKEN');

    const expired = jwt.sign({ role: 'admin' }, process.env.JWT_SECRET!, {
      subject: '00000000-0000-0000-0000-000000000000',
      issuer: 'tomato-live',
      expiresIn: -10,
    });
    const e = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${expired}`);
    expect(e.status).toBe(401);
    expect(e.body.error.code).toBe('TOKEN_EXPIRED');

    const none = jwt.sign({ role: 'admin' }, '', { algorithm: 'none', subject: 'x', issuer: 'tomato-live' });
    expect((await request(app).get('/api/auth/me').set('Authorization', `Bearer ${none}`)).status).toBe(401);
  });
});
