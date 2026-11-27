import React, { useEffect, useState } from "react";
import {
  Alert,
  Button,
  Group,
  LoadingOverlay,
  Paper,
  Stack,
  Table,
  Text,
  TextInput,
  Title,
} from "@mantine/core";
import { useTranslation } from "react-i18next";
import SettingsTitle from "@/components/settings/settings-title";
import { DocumentTitle } from "@/components/ui/document-title.tsx";
import api from "@/lib/api-client";
import { getAppUrl } from "@/lib/config";
import CopyTextButton from "@/components/common/copy";

interface McpToken {
  id: string;
  name: string;
  tokenLastFour: string;
  scopes: Array<"read" | "write">;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

interface CreatedMcpToken extends McpToken {
  token: string;
}

interface PaginationResult<T> {
  items: T[];
}

export default function McpTokenPage() {
  const { t } = useTranslation();
  const [tokens, setTokens] = useState<McpToken[]>([]);
  const [name, setName] = useState("");
  const [createdToken, setCreatedToken] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function loadTokens() {
    setLoading(true);
    setError(null);
    try {
      const req = await api.post<PaginationResult<McpToken>>(
        "/mcp-tokens/list",
        {},
      );
      const payload = req.data as PaginationResult<McpToken> & { data?: PaginationResult<McpToken> };
      const result = payload.items ? payload : (payload.data ?? payload);
      setTokens(result.items ?? []);
    } catch (err: any) {
      setError(err?.response?.data?.message ?? "Failed to load MCP tokens");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadTokens();
  }, []);

  async function createToken() {
    if (!name.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      const req = await api.post<CreatedMcpToken>("/mcp-tokens/create", {
        name: name.trim(),
        scopes: ["read", "write"],
      });
      const payload = req.data as CreatedMcpToken & { data?: CreatedMcpToken };
      const created = (payload.data ?? payload) as CreatedMcpToken;
      setCreatedToken(created.token ?? null);
      setName("");
      await loadTokens();
    } catch (err: any) {
      setError(err?.response?.data?.message ?? "Failed to create MCP token");
    } finally {
      setSubmitting(false);
    }
  }

  async function revokeToken(tokenId: string) {
    setError(null);
    try {
      await api.post("/mcp-tokens/revoke", { tokenId });
      await loadTokens();
    } catch (err: any) {
      setError(err?.response?.data?.message ?? "Failed to revoke MCP token");
    }
  }

  return (
    <>
      <DocumentTitle title={t("MCP tokens")} />
      <SettingsTitle title={t("MCP tokens")} />

      <Stack>
        <Alert color="blue" variant="light">
          <Text size="sm">{t("MCP server URL")}: <Text span ff="monospace">{`${getAppUrl()}/mcp`}</Text></Text>
          <Text size="sm" c="dimmed">
            {t("Create a token below and connect with Authorization: Bearer <token>. Tokens are shown once.")}
          </Text>
        </Alert>

        {error && <Alert color="red" variant="light">{error}</Alert>}

        {createdToken && (
          <Alert color="green" variant="light" title={t("Token created")}>
            <Stack gap="xs">
              <Text size="sm">{t("Copy this token now. It will not be shown again.")}</Text>
              <Group>
                <Text ff="monospace" style={{ wordBreak: "break-all" }}>{createdToken}</Text>
                <CopyTextButton text={createdToken} />
              </Group>
              <Button variant="subtle" onClick={() => setCreatedToken(null)}>{t("Dismiss")}</Button>
            </Stack>
          </Alert>
        )}

        <Group align="end">
          <TextInput
            label={t("Token name")}
            placeholder={t("e.g. Claude Desktop")}
            value={name}
            onChange={(e) => setName(e.currentTarget.value)}
            style={{ flex: 1 }}
          />
          <Button loading={submitting} onClick={createToken} disabled={!name.trim()}>
            {t("Create MCP token")}
          </Button>
        </Group>

        <Paper withBorder p="md" pos="relative">
          <LoadingOverlay visible={loading} />
          <Title order={5} mb="sm">{t("Your tokens")}</Title>
          <Table>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>{t("Name")}</Table.Th>
                <Table.Th>{t("Scopes")}</Table.Th>
                <Table.Th>{t("Last used")}</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {tokens.map((token) => (
                <Table.Tr key={token.id}>
                  <Table.Td>{token.name} <Text span c="dimmed" ff="monospace">...{token.tokenLastFour}</Text></Table.Td>
                  <Table.Td>{token.scopes.join(", ")}</Table.Td>
                  <Table.Td>{token.lastUsedAt ? new Date(token.lastUsedAt).toLocaleString() : t("Never")}</Table.Td>
                  <Table.Td>
                    <Button size="xs" variant="light" color="red" onClick={() => revokeToken(token.id)}>
                      {t("Revoke")}
                    </Button>
                  </Table.Td>
                </Table.Tr>
              ))}
              {!loading && tokens.length === 0 && (
                <Table.Tr><Table.Td colSpan={4}>{t("No MCP tokens yet")}</Table.Td></Table.Tr>
              )}
            </Table.Tbody>
          </Table>
        </Paper>
      </Stack>
    </>
  );
}
