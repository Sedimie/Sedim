import { env } from './env'

/** `email` is a normalized address. The domain must match exactly; subdomains do not count. */
export const isTeam = (email: string) => email.slice(email.lastIndexOf('@') + 1) === env.teamDomain
