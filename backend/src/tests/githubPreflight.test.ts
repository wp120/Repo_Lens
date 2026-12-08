import test from "node:test";
import assert from "node:assert/strict";
import {
  isIndexableSourceFile,
  type GitHubIngestionLimits,
} from "../services/githubIngestionLimits.js";
import {
  stageRepositoryInventory,
  listIndexableInventory,
  type InventoryDb,
} from "../services/ingestionInventory.js";

function fakeDb() {
  const inserted: any[] = [];
  let pendingMarker: any = null;
  const db: InventoryDb = {
    async $executeRawUnsafe(query: string, ...values: unknown[]) {
      if (query.includes("DELETE FROM branch_repository_files")) return 0;
      if (query.includes("UPDATE branch_indexes")) {
        pendingMarker = values[3];
        return 1;
      }
      return 0;
    },
    async $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T> {
      if (query.includes("INSERT INTO branch_repository_files")) {
        // values: [branchIndexId, attempt, token, (id,filePath,blobSha,sizeBytes,isIndexable) x N]
        const returning: any[] = [];
        for (let i = 3; i < values.length; i += 5) {
          const row = {
            id: values[i],
            filePath: values[i + 1],
            blobSha: values[i + 2],
            sizeBytes: values[i + 3],
            isIndexable: values[i + 4],
          };
          if (!inserted.some((r) => r.filePath === row.filePath)) {
            inserted.push(row);
            returning.push({ is_indexable: row.isIndexable, size_bytes: row.sizeBytes });
          }
        }
        return returning as T;
      }
      if (query.includes("SELECT id FROM branch_indexes")) return [{ id: "branch" }] as T;
      if (query.includes("FROM branch_repository_files")) {
        // listIndexableInventory query: values = [branchIndexId, attempt, batchSize, offset]
        const limit = Number(values[2] ?? 200);
        const offset = Number(values[3] ?? 0);
        const rows = inserted
          .filter((r) => r.isIndexable)
          .sort((a, b) => String(a.filePath).localeCompare(String(b.filePath)))
          .slice(offset, offset + limit)
          .map((r) => ({ file_path: r.filePath, blob_sha: r.blobSha, size_bytes: r.sizeBytes }));
        return rows as T;
      }
      return [] as T;
    },
  };
  return { db, inserted, getPendingMarker: () => pendingMarker };
}


test("isIndexableSourceFile filters out excluded directories, binaries, and lockfiles", () => {
  // Eligible source files
  assert.equal(isIndexableSourceFile("src/index.ts"), true);
  assert.equal(isIndexableSourceFile("lib/utils.py"), true);
  assert.equal(isIndexableSourceFile("components/Button.tsx"), true);
  assert.equal(isIndexableSourceFile("main.go"), true);
  assert.equal(isIndexableSourceFile("docs/readme.md"), true);

  // Excluded directories
  assert.equal(isIndexableSourceFile("node_modules/pkg/index.js"), false);
  assert.equal(isIndexableSourceFile("dist/bundle.js"), false);
  assert.equal(isIndexableSourceFile("build/output.js"), false);
  assert.equal(isIndexableSourceFile(".git/hooks/pre-commit.sh"), false);
  assert.equal(isIndexableSourceFile("vendor/bundle/lib.rb"), false);
  assert.equal(isIndexableSourceFile(".next/static/chunks/app.js"), false);
  assert.equal(isIndexableSourceFile("venv/lib/python3.10/site.py"), false);

  // Excluded file types / lockfiles / minified
  assert.equal(isIndexableSourceFile("package-lock.json"), false);
  assert.equal(isIndexableSourceFile("yarn.lock"), false);
  assert.equal(isIndexableSourceFile("Cargo.lock"), false);
  assert.equal(isIndexableSourceFile("app.min.js"), false);
  assert.equal(isIndexableSourceFile("style.bundle.css"), false);
  assert.equal(isIndexableSourceFile("dist/bundle.js.map"), false);
  assert.equal(isIndexableSourceFile("image.png"), false);
  assert.equal(isIndexableSourceFile("binary.wasm"), false);
  assert.equal(isIndexableSourceFile("document.pdf"), false);
});

test("stageRepositoryInventory rejects when an individual file exceeds maxFileSizeBytes", async () => {
  const limits: GitHubIngestionLimits = {
    repositorySizeKb: 1000,
    indexableFileCount: 100,
    indexableSourceBytes: 100000,
    maxFileSizeBytes: 100, // Strict 100 bytes
  };

  const fakeFetcher: typeof fetch = async () => {
    return new Response(
      JSON.stringify({
        truncated: false,
        tree: [{ type: "blob", path: "large.ts", size: 150, sha: "sha-large" }],
      }),
      { status: 200 },
    );
  };

  const { db } = fakeDb();
  await assert.rejects(
    stageRepositoryInventory({
      owner: "owner",
      repository: "repo",
      commitSha: "a".repeat(40),
      branchIndexId: "branch-1",
      ingestionAttempt: 1,
      processingToken: "tok",
      limits,
      fetcher: fakeFetcher,
      db,
    }),
  );
});

test("stageRepositoryInventory rejects when cumulative source size exceeds indexableSourceBytes", async () => {
  const limits: GitHubIngestionLimits = {
    repositorySizeKb: 1000,
    indexableFileCount: 100,
    indexableSourceBytes: 100,
    maxFileSizeBytes: 1000,
  };

  const fakeFetcher: typeof fetch = async () => {
    return new Response(
      JSON.stringify({
        truncated: false,
        tree: [
          { type: "blob", path: "file1.ts", size: 60, sha: "sha-1" },
          { type: "blob", path: "file2.ts", size: 60, sha: "sha-2" },
        ],
      }),
      { status: 200 },
    );
  };

  const { db } = fakeDb();
  await assert.rejects(
    stageRepositoryInventory({
      owner: "owner",
      repository: "repo",
      commitSha: "b".repeat(40),
      branchIndexId: "branch-1",
      ingestionAttempt: 1,
      processingToken: "tok",
      limits,
      fetcher: fakeFetcher,
      db,
    }),
  );
});

test("stageRepositoryInventory traverses nested directories non-recursively and persists complete inventory incrementally", async () => {
  const limits: GitHubIngestionLimits = {
    repositorySizeKb: 1000,
    indexableFileCount: 100,
    indexableSourceBytes: 100000,
    maxFileSizeBytes: 10000,
  };

  const rootSha = "a".repeat(40);
  const srcSha = "b".repeat(40);
  const nestedSha = "c".repeat(40);
  const calls: string[] = [];

  const fakeFetcher: typeof fetch = async (url) => {
    const urlStr = url.toString();
    calls.push(urlStr);
    if (urlStr.endsWith(`/git/trees/${rootSha}`)) {
      return new Response(JSON.stringify({
        truncated: false,
        tree: [
          { type: "tree", path: "src", sha: srcSha },
          { type: "blob", path: "README.md", size: 40, sha: "sha-readme" },
          { type: "blob", path: "package-lock.json", size: 40, sha: "sha-lock" },
          { type: "blob", path: "assets/logo.png", size: 20, sha: "sha-img" },
        ],
      }), { status: 200 });
    }
    if (urlStr.endsWith(`/git/trees/${srcSha}`)) {
      return new Response(JSON.stringify({
        truncated: false,
        tree: [
          { type: "tree", path: "utils", sha: nestedSha },
          { type: "blob", path: "index.ts", size: 60, sha: "sha-index" },
        ],
      }), { status: 200 });
    }
    if (urlStr.endsWith(`/git/trees/${nestedSha}`)) {
      return new Response(JSON.stringify({
        truncated: false,
        tree: [
          { type: "blob", path: "helper.ts", size: 30, sha: "sha-helper" },
          { type: "commit", path: "vendor-submodule", sha: "sha-sub" }, // ignored
        ],
      }), { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  };

  const { db, inserted, getPendingMarker } = fakeDb();
  const batches: number[] = [];
  const summary = await stageRepositoryInventory({
    owner: "owner",
    repository: "repo",
    commitSha: rootSha,
    branchIndexId: "branch-1",
    ingestionAttempt: 2,
    processingToken: "tok",
    limits,
    fetcher: fakeFetcher,
    onBatch: (s) => batches.push(s.repositoryFilePathCount),
    db,
  });

  // No recursive=1 calls
  assert.equal(calls.some((c) => c.includes("recursive=1")), false);
  assert.equal(calls.filter((c) => c.includes("/git/trees/")).length, 3);

  // Complete inventory persisted (includes non-indexable blobs; excludes tree/submodule)
  assert.deepEqual(inserted.map((r) => r.filePath).sort(), [
    "README.md",
    "assets/logo.png",
    "package-lock.json",
    "src/index.ts",
    "src/utils/helper.ts",
  ].sort());
  // No duplicates
  assert.equal(new Set(inserted.map((r) => r.filePath)).size, inserted.length);

  const indexable = inserted.filter((r) => r.isIndexable).map((r) => r.filePath).sort();
  assert.deepEqual(indexable, ["README.md", "src/index.ts", "src/utils/helper.ts"].sort());

  assert.deepEqual(summary, {
    repositoryFilePathCount: 5,
    indexableFileCount: 3,
    indexableSourceBytes: 130,
  });
  assert.ok(batches.length >= 1);
  assert.ok(getPendingMarker());
});

test("stageRepositoryInventory fails safely when a non-recursive tree response is truncated", async () => {
  const limits: GitHubIngestionLimits = {
    repositorySizeKb: 1000,
    indexableFileCount: 100,
    indexableSourceBytes: 100000,
    maxFileSizeBytes: 10000,
  };
  const rootSha = "d".repeat(40);
  const fakeFetcher: typeof fetch = async () => new Response(JSON.stringify({ truncated: true, tree: [] }), { status: 200 });
  const { db } = fakeDb();
  await assert.rejects(
    stageRepositoryInventory({ owner: "o", repository: "r", commitSha: rootSha, branchIndexId: "b", ingestionAttempt: 1, processingToken: "t", limits, fetcher: fakeFetcher, db }),
  );
});

test("listIndexableInventory yields staged indexable rows in batches", async () => {
  const db: InventoryDb = {
    async $executeRawUnsafe() { return 0; },
    async $queryRawUnsafe<T = unknown>(_q: string, ...values: unknown[]): Promise<T> {
      const limit = Number(values[2]);
      const offset = Number(values[3]);
      const all = [
        { file_path: "a.ts", blob_sha: "1", size_bytes: 1 },
        { file_path: "b.ts", blob_sha: "2", size_bytes: 2 },
        { file_path: "c.ts", blob_sha: "3", size_bytes: 3 },
      ];
      return all.slice(offset, offset + limit) as T;
    },
  };

  const batches: Array<Array<{ path: string; size: number; sha: string }>> = [];
  for await (const batch of listIndexableInventory("branch", 1, 2, db)) {
    batches.push(batch);
  }
  assert.deepEqual(batches, [
    [{ path: "a.ts", size: 1, sha: "1" }, { path: "b.ts", size: 2, sha: "2" }],
    [{ path: "c.ts", size: 3, sha: "3" }],
  ]);
});
