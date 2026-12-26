// src/app/api/payments/[[...all]]/route.ts
// All routes of payments. Next.js needs this exact path.

import { paymentsHandler } from '@/sedim/payments/config'

export const dynamic = 'force-dynamic'

export { paymentsHandler as GET, paymentsHandler as POST }
