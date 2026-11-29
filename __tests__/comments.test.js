// @ts-check

import { and, eq } from "drizzle-orm";
import fastify from "fastify";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { articles, comments } from "../db/schema/index.js";
import init from "../server/plugin.js";

// База в тестах живёт в памяти, но в пределах файла она общая: каждый тест
// заводит свои статьи, чтобы не зависеть от порядка выполнения.
describe("comments", () => {
  let app;

  const findArticle = async ({ title, content }) => {
    const [article] = await app.db
      .select()
      .from(articles)
      .where(and(eq(articles.title, title), eq(articles.content, content)))
      .limit(1);

    return article ?? null;
  };

  const findComment = async (articleId, content) => {
    const [comment] = await app.db
      .select()
      .from(comments)
      .where(and(eq(comments.articleId, articleId), eq(comments.content, content)))
      .limit(1);

    return comment ?? null;
  };

  const createArticle = async (title) => {
    const articleData = { title, content: `${title} content` };

    await app.inject({ method: "POST", url: "/articles", payload: { data: articleData } });

    return findArticle(articleData);
  };

  beforeAll(async () => {
    app = fastify({
      exposeHeadRoutes: false,
      logger: { target: "pino-pretty" },
    });
    await init(app);
  });

  afterAll(async () => {
    await app.close();
  });

  test("article page has comment form and empty list", async () => {
    const article = await createArticle("Comments - empty list");

    const response = await app.inject({ method: "GET", url: `/articles/${article.id}` });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain(`/articles/${article.id}/comments`);
    expect(response.body).toContain("No comments yet");
  });

  test("create comment - POST /articles/:id/comments", async () => {
    const article = await createArticle("Comments - create");

    const response = await app.inject({
      method: "POST",
      url: `/articles/${article.id}/comments`,
      payload: { data: { content: "First comment" } },
    });

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe(`/articles/${article.id}`);
    await expect(findComment(article.id, "First comment")).resolves.not.toBeNull();
  });

  test("comment is shown on article page", async () => {
    const article = await createArticle("Comments - show");

    await app.inject({
      method: "POST",
      url: `/articles/${article.id}/comments`,
      payload: { data: { content: "Visible comment" } },
    });

    const response = await app.inject({ method: "GET", url: `/articles/${article.id}` });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("Visible comment");
    expect(response.body).not.toContain("No comments yet");
  });

  test("comments belong to their own article", async () => {
    const article = await createArticle("Comments - own A");
    const otherArticle = await createArticle("Comments - own B");

    await app.inject({
      method: "POST",
      url: `/articles/${article.id}/comments`,
      payload: { data: { content: "Only for A" } },
    });

    const response = await app.inject({
      method: "GET",
      url: `/articles/${otherArticle.id}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain("Only for A");
  });

  test("empty comment is rejected", async () => {
    const article = await createArticle("Comments - empty content");

    const response = await app.inject({
      method: "POST",
      url: `/articles/${article.id}/comments`,
      payload: { data: { content: "" } },
    });

    expect(response.statusCode).toBe(422);
    expect(response.body).toContain("Failed to add comment");
    expect(await findComment(article.id, "")).toBeNull();
  });

  test("comment to missing article is not found", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/articles/999999/comments",
      payload: { data: { content: "Ghost comment" } },
    });

    expect(response.statusCode).toBe(404);
  });

  test("comment content is escaped", async () => {
    const article = await createArticle("Comments - escaping");

    await app.inject({
      method: "POST",
      url: `/articles/${article.id}/comments`,
      payload: { data: { content: "<script>alert(1)</script>" } },
    });

    const response = await app.inject({ method: "GET", url: `/articles/${article.id}` });

    expect(response.body).not.toContain("<script>alert(1)</script>");
    expect(response.body).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  test("deleting article deletes its comments", async () => {
    const article = await createArticle("Comments - cascade");

    await app.inject({
      method: "POST",
      url: `/articles/${article.id}/comments`,
      payload: { data: { content: "Doomed comment" } },
    });
    await expect(findComment(article.id, "Doomed comment")).resolves.not.toBeNull();

    const response = await app.inject({
      method: "DELETE",
      url: `/articles/${article.id}`,
    });

    expect(response.statusCode).toBe(302);
    expect(await findComment(article.id, "Doomed comment")).toBeNull();
  });
});
