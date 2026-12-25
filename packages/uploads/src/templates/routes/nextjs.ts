// src/app/api/uploads/[[...all]]/route.ts
// All routes of uploads. Next.js needs this exact path.

import { uploadsHandler } from '@/sedim/uploads/config'

export const dynamic = 'force-dynamic'

export { uploadsHandler as DELETE, uploadsHandler as GET, uploadsHandler as POST, uploadsHandler as PUT }
