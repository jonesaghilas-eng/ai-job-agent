export const LOCAL_MODE = process.env.NEXUS_LOCAL_MODE === 'true';

export const LOCAL_USER_EMAIL = (process.env.NEXUS_LOCAL_USER_EMAIL ?? 'jonesaghilas@gmail.com').trim().toLowerCase();
export const LOCAL_USER_NAME = (process.env.NEXUS_LOCAL_USER_NAME ?? 'Jones Dabbab').trim() || 'Jones Dabbab';
