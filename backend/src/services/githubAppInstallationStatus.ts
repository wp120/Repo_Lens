import { prisma } from "../database/prisma.js";

export interface UserInstallationSummary {
  installationId: string;
  accountLogin: string;
  accountType: string;
  suspended: boolean;
}

export interface UserInstallationReader {
  listForUser(userId: string): Promise<UserInstallationSummary[]>;
}

export const prismaUserInstallationReader: UserInstallationReader = {
  async listForUser(userId) {
    const rows = await prisma.githubAppInstallation.findMany({
      where: { userId },
      orderBy: { createdAt: "asc" },
      select: {
        installationId: true,
        accountLogin: true,
        accountType: true,
        isSuspended: true,
      },
    });

    return rows.map((row) => ({
      installationId: row.installationId.toString(),
      accountLogin: row.accountLogin,
      accountType: row.accountType,
      suspended: row.isSuspended,
    }));
  },
};
