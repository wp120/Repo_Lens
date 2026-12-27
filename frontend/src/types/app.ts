export interface User {
  id: string;
  name: string;
  email: string;
  avatarUrl?: string;
  isDemo: boolean;
}

export interface Citation {
  label: string;
  url: string;
  filePath: string;
  startLine: number;
  endLine: number;
  commitSha: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
  citations?: Citation[];
}

export type BranchStatus = "ready" | "indexing" | "failed";

export interface Conversation {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: ChatMessage[];
  hasMessages?: boolean;
  isExistingEmptyConversation?: boolean;
  isLoading?: boolean;
}

export type ConversationSummary = Conversation;

export interface RepositoryBranch {
  id: string;
  name: string;
  status: BranchStatus;
  conversations: Conversation[];
}

export interface Repository {
  id: string;
  name: string;
  owner: string;
  url: string;
  branches: RepositoryBranch[];
}

export interface IngestionLimits {
  lifetimeIngestionsPerUser: number;
  repositorySizeKb: number;
  indexableFileCount: number;
  indexableSourceBytes: number;
  maxFileSizeBytes: number;
  maxChunkChars: number;
  maxTokensPerChunk: number;
  minChunkChars: number;
  targetChunkChars: number;
  chunkOverlapLines: number;
  embeddingBatchSize: number;
}

export interface OverviewStats {
  repositories: {
    total: number;
    private: number;
    public: number;
    unknown: number;
  };
  usage: {
    readyBranches: number;
    conversations: number;
    ingestionsUsed: number;
    ingestionLimit: number;
    ingestionsRemaining: number;
  };
  limits: IngestionLimits;
}
