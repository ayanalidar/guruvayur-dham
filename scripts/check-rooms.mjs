import { PrismaClient } from '@prisma/client';
const db = new PrismaClient();
const rooms = await db.room.findMany({ select: { slug: true, name: true, active: true, totalUnits: true }, orderBy: { price: 'asc' } });
console.log(JSON.stringify(rooms, null, 1));
await db.$disconnect();
