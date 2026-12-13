import "../src/config/loadEnv.js";
import bcrypt from "bcryptjs";
import { prisma } from "../src/database/prisma.js";
import { normalizeEmail } from "../src/services/authValidation.js";

// Keep in sync with backend/src/services/auth.ts.
const bcryptRounds = 12;

const demoEmails = [
  "user1@demo.com",
  "user2@demo.com",
  "user3@demo.com",
  "user4@demo.com",
  "user5@demo.com",
  "user6@demo.com",
].map(normalizeEmail);

async function provisionDemoAccounts(): Promise<void> {
  const password = process.env.DEMO_ACCOUNT_PASSWORD;
  if (!password) {
    throw new Error("DEMO_ACCOUNT_PASSWORD must be set to a non-empty value.");
  }

  const existingUsers = await prisma.user.findMany({
    where: { email: { in: demoEmails } },
    select: { email: true, isDemo: true },
  });
  const existingEmails = new Set(existingUsers.map((user) => user.email));
  const conflictingEmails = existingUsers
    .filter((user) => !user.isDemo)
    .map((user) => user.email);

  if (conflictingEmails.length > 0) {
    throw new Error(
      [
        "Refusing to provision demo accounts because these email addresses",
        "already belong to non-demo accounts:",
        ...conflictingEmails.map((email) => `  - ${email}`),
        "No database changes were made.",
      ].join("\n"),
    );
  }

  const missingEmails = demoEmails.filter(
    (email) => !existingEmails.has(email),
  );
  const alreadyProvisionedEmails = demoEmails.filter((email) =>
    existingEmails.has(email),
  );

  if (missingEmails.length > 0) {
    const passwordHash = await bcrypt.hash(password, bcryptRounds);
    await prisma.$transaction(async (transaction) => {
      for (const email of missingEmails) {
        await transaction.user.create({
          data: {
            email,
            passwordHash,
            isDemo: true,
          },
        });
      }
    });
  }

  console.log("Demo account provisioning complete.");
  if (missingEmails.length === 0) {
    console.log("Created accounts: none");
  } else {
    console.log(`Created accounts (${missingEmails.length}):`);
    console.log(formatEmails(missingEmails));
  }
  if (alreadyProvisionedEmails.length === 0) {
    console.log("Already existed: none");
  } else {
    console.log(
      `Already existed (${alreadyProvisionedEmails.length}, unchanged):`,
    );
    console.log(formatEmails(alreadyProvisionedEmails));
  }
}

function formatEmails(emails: readonly string[]): string {
  return emails.map((email) => `  - ${email}`).join("\n");
}

provisionDemoAccounts()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
