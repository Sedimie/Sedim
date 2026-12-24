import { teamDomain } from './env'

export const isTeam = (email: string) => email.slice(email.lastIndexOf('@') + 1).toLowerCase() === teamDomain
