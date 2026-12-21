import bcrypt from 'bcryptjs';
import { env } from '../../config/env';

export const hashPassword = (plain: string): Promise<string> => bcrypt.hash(plain, env.BCRYPT_ROUNDS);
export const verifyPassword = (plain: string, hash: string): Promise<boolean> => bcrypt.compare(plain, hash);

// Used to keep login timing uniform when the email does not exist.
let dummyHash: string | undefined;
export async function burnPasswordCheck(plain: string): Promise<void> {
  dummyHash ??= await bcrypt.hash('timing-equalizer', env.BCRYPT_ROUNDS);
  await bcrypt.compare(plain, dummyHash);
}
