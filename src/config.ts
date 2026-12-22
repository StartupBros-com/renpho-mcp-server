export interface RenphoConfig {
  email: string;
  password: string;
  logLevel: string;
  friendId?: string;
}

export function loadConfig(): RenphoConfig {
  const email = process.env.RENPHO_EMAIL;
  const password = process.env.RENPHO_PASSWORD;

  if (!email || !password) {
    throw new Error('RENPHO_EMAIL and RENPHO_PASSWORD environment variables are required');
  }

  const friendId = process.env.RENPHO_FRIEND_ID?.trim().toLowerCase();
  if (friendId && friendId !== 'auto' && !/^[1-9]\d*$/.test(friendId)) {
    throw new Error('RENPHO_FRIEND_ID must be a decimal user ID or auto');
  }

  return {
    ...(friendId ? { friendId } : {}),
    email,
    password,
    logLevel: process.env.LOG_LEVEL || 'info'
  };
}
