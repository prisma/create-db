export const DEFAULT_PRISMA_SCHEMA = `// use prisma-8
// This is your Prisma 8 schema. Add your models below, then push them to
// your database.
`;

// The empty-state example: two related models to edit before pushing. It
// matches the sample shown on the Connect tab (db.orm.public.User).
export const EXAMPLE_PRISMA_SCHEMA = `// use prisma-8
// This is your Prisma 8 schema. Edit the models, then push them to your
// database.

model User {
  id        Int      @id @default(autoincrement())
  email     String   @unique
  name      String?
  createdAt DateTime @default(now())
  posts     Post[]
}

model Post {
  id        Int      @id @default(autoincrement())
  title     String
  content   String?
  published Boolean  @default(false)
  author    User     @relation(fields: [authorId], references: [id])
  authorId  Int
}
`;
