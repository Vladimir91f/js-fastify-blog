// @ts-check

import { createInsertSchema } from "drizzle-zod";
import { comments } from "../../db/schema/index.js";
import { formatErrors } from "./errors.js";

// Как и у статьи, схема выводится из схемы таблицы, а сверху добавлен только
// запрет пустой строки. articleId в форму не попадает: он берётся из URL.
const commentSchema = createInsertSchema(comments, {
  content: (schema) => schema.min(1),
}).pick({ content: true });

export const validateComment = (data) => {
  const result = commentSchema.safeParse(data ?? {});

  return result.success
    ? { data: result.data, errors: null }
    : { data: null, errors: formatErrors(result.error) };
};
