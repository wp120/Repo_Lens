import { useEffect, useState } from "react";
import { useNavigate, useOutletContext, useParams } from "react-router-dom";
import { ConversationPanel } from "../components/ConversationPanel";
import { OverviewPage } from "./OverviewPage";
import type { Repository } from "../types/app";
import { conversationService } from "../services/conversationService";
import { useRef } from "react";

interface DashboardContext {
  repositories: Repository[];
  onAddRepository: () => void;
  onRepositoriesChange: (repositories: Repository[]) => void;
}

export function DashboardPage() {
  const { repositories, onAddRepository, onRepositoriesChange } =
    useOutletContext<DashboardContext>();
  const { branchId, conversationId } = useParams();
  const showDefaultDashboard = branchId === undefined;
  const repository =
    repositories.find((item) =>
      item.branches.some((branch) => branch.id === branchId),
    ) ?? null;
  const branch =
    repository?.branches.find((item) => item.id === branchId) ?? null;
  const stub = branch?.conversations.find((item) => item.id === conversationId) ?? null;
  const [conversation, setConversation] = useState<typeof stub>(null);
  const navigate = useNavigate();
  const pendingClientId = useRef<string | null>(null);

  useEffect(() => {
    setConversation(null);
    pendingClientId.current = null;
    if (!conversationId) return;
    let active = true;
    conversationService
      .get(conversationId)
      .then((loaded) => {
        if (active) setConversation(loaded);
      })
      .catch(() => {
        if (active) navigate("/dashboard", { replace: true });
      });
    return () => { active = false; };
  }, [conversationId, navigate]);

  async function sendMessage(content: string) {
    if (!conversation) return;
    const clientId = pendingClientId.current ?? crypto.randomUUID();
    pendingClientId.current = clientId;

    if (conversation.title === "New conversation") {
      const optimisticTitle = titleFromMessage(content);
      setConversation((current) =>
        current
          ? { ...current, title: optimisticTitle, hasMessages: true, isLoading: true }
          : current,
      );
      onRepositoriesChange(
        repositories.map((repository) => ({
          ...repository,
          branches: repository.branches.map((branch) => ({
            ...branch,
            conversations: branch.conversations.map((item) =>
              item.id === conversation.id
                ? { ...item, title: optimisticTitle, hasMessages: true }
                : item,
            ),
          })),
        })),
      );
    } else {
      setConversation((current) => current ? { ...current, isLoading: true } : current);
    }
    try {
      const { assistant, title } = await conversationService.send(conversation.id, content, clientId);
      pendingClientId.current = null;
      setConversation((current) => current ? {
        ...current,
        title,
        hasMessages: true,
        isLoading: false,
        messages: [
          ...current.messages,
          { id: crypto.randomUUID(), role: "user", content, createdAt: new Date().toISOString() },
          assistant,
        ],
      } : current);
      onRepositoriesChange(
        repositories.map((repository) => ({
          ...repository,
          branches: repository.branches.map((branch) => ({
            ...branch,
            conversations: branch.conversations.map((item) =>
              item.id === conversation.id
                ? { ...item, title, hasMessages: true }
                : item,
            ),
          })),
        })),
      );
    } catch (error) {
      setConversation((current) => current ? { ...current, isLoading: false } : current);
      throw error;
    }
  }

  if (showDefaultDashboard) return <OverviewPage />;

  return (
    <ConversationPanel
      branch={branch}
      conversation={conversation}
      hasRepositories={repositories.length > 0}
      onAddRepository={onAddRepository}
      repository={repository}
      onSendMessage={sendMessage}
    />
  );
}

function titleFromMessage(content: string) {
  const words = content.trim().replace(/\s+/g, " ").split(" ");
  const title = words.slice(0, 8).join(" ");
  return title.length > 50 ? `${title.slice(0, 47)}...` : title;
}
