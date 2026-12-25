// src/sedim/mongo.ts
// The MongoDB connection of Sedim. The database is the one named in DATABASE_URL.
import { MongoClient } from 'mongodb'

// reused on hot reload, so dev does not run out of connections
const shared = globalThis as unknown as { sedimMongo?: MongoClient }
const client = shared.sedimMongo ?? new MongoClient(process.env['DATABASE_URL']!, { ignoreUndefined: true })
if (process.env['NODE_ENV'] !== 'production') shared.sedimMongo = client

export const mongo = client.db()
