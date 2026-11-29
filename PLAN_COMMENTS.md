# План: комментарии к статьям

## Цель

Читатель открывает страницу статьи (`GET /articles/:id`), видит под текстом список
комментариев и форму. Отправляет форму — комментарий сохраняется, читатель
возвращается на ту же статью и видит его в списке.

## Границы

Входит:

- плоский список комментариев (без ответов и вложенности);
- создание комментария анонимом (без имени автора, без аутентификации);
- вывод списка под текстом статьи в порядке создания;
- валидация непустого текста и повторный показ формы с ошибкой.

Не входит (осознанно, чтобы не раздувать пример):

- редактирование и удаление комментариев;
- модерация, капча, антиспам, rate limit;
- пагинация;
- авторство (имя/пользователь) — при желании добавляется отдельным шагом.

Существующее поведение не трогаем: миграция только добавляет таблицу, статьи и их
маршруты остаются как есть. Попутный фикс 500 на несуществующей статье —
отдельный необязательный пункт в конце.

## 1. Схема БД

Файл: `db/schema/index.js`.

```js
import { index, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";

// Комментарий живёт ровно у одной статьи. ON DELETE CASCADE выбран потому, что
// без статьи комментарий не имеет адреса: страницы, где его показать, больше нет.
export const comments = pgTable(
  "comments",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    articleId: integer("article_id")
      .notNull()
      .references(() => articles.id, { onDelete: "cascade" }),
    content: text("content").notNull(),
    createdAt: timestamp("created_at", { mode: "string" }).notNull().defaultNow(),
  },
  (table) => [index("comments_article_id_idx").on(table.articleId)],
);

export default { articles, comments };
```

Важно:

- `articles` объявляется выше `comments` — на него ссылается `references`;
- snake_case колонок сохраняется, как в `articles`;
- `mode: "string"` — чтобы `formatDate` работал с тем же типом, что у статьи.

## 2. Миграция

```bash
pnpm run db:generate
```

Ожидаемый результат:

- новый файл `db/migrations/0001_<random_name>.sql`:

  ```sql
  CREATE TABLE "comments" (
    "id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (...),
    "article_id" integer NOT NULL,
    "content" text NOT NULL,
    "created_at" timestamp DEFAULT now() NOT NULL
  );
  ALTER TABLE "comments"
    ADD CONSTRAINT "comments_article_id_articles_id_fk"
    FOREIGN KEY ("article_id") REFERENCES "public"."articles"("id")
    ON DELETE cascade ON UPDATE no action;
  CREATE INDEX "comments_article_id_idx" ON "comments" USING btree ("article_id");
  ```

- `db/migrations/meta/_journal.json` — новая запись idx 1;
- `db/migrations/meta/0001_snapshot.json` — снимок схемы.

Миграцию руками не правим: её применяет существующий `dbPlugin` на старте
(`migratePg`/`migratePglite`, папка `./db/migrations`). Требование прежнее —
запуск из корня репозитория. Проверка: удалить локальную `database/` и
`make dev` — таблица создаётся автоматически.

## 3. Валидатор

Новый файл: `server/validators/comment.js` по образцу `article.js`.

```js
import { createInsertSchema } from "drizzle-zod";
import { comments } from "../../db/schema/index.js";

const commentSchema = createInsertSchema(comments, {
  content: (schema) => schema.min(1),
}).pick({ content: true });

export const validateComment = (data) => {
  const result = commentSchema.safeParse(data ?? {});
  return result.success
    ? { data: result.data, errors: null }
    : { data: null, errors: formatErrors(result.error) };
};
```

`formatErrors` сейчас приватная функция в `server/validators/article.js`.
Чтобы не копировать её, вынести в `server/validators/errors.js`
(`export const formatErrors = ...`) и импортировать в оба валидатора.
Шаблоны ждут именно `{ path, message }` — контракт сохраняется.

## 4. Маршруты

Файл: `server/routes/articles.js`.

Добавить импорты: `asc` из `drizzle-orm`, `comments` из схемы,
`validateComment` из валидатора.

Хелпер списка:

```js
const listComments = async (articleId) =>
  app.db
    .select()
    .from(comments)
    .where(eq(comments.articleId, Number(articleId)))
    .orderBy(asc(comments.createdAt), asc(comments.id));
```

Сортировка по `createdAt`, затем по `id`: у записей, созданных в одну секунду,
порядок остаётся предсказуемым.

Изменить `GET /articles/:id`:

```js
.get("/articles/:id", { name: "article" }, async (req, reply) => {
  const article = await findArticle(req.params.id);
  if (!article) {
    return reply.callNotFound();
  }
  reply.render("articles/show", {
    article,
    articleComments: await listComments(article.id),
  });
  return reply;
})
```

Имя переменной `articleComments`, а не `comments`: `comments` — это таблица из
импорта, локальная переменная её затенит.

Новый маршрут:

```js
.post("/articles/:id/comments", { name: "articleComments" }, async (req, reply) => {
  const article = await findArticle(req.params.id);
  if (!article) {
    return reply.callNotFound();
  }

  const { data, errors } = validateComment(req.body.data);
  const articleComments = await listComments(article.id);

  if (errors) {
    req.flash("error", i18next.t("views.comment.create.error"));
    reply.code(422);
    reply.render("articles/show", {
      article,
      articleComments,
      comment: req.body.data ?? {},
      errors,
    });
    return reply;
  }

  await app.db.insert(comments).values({ ...data, articleId: article.id });
  req.flash("info", i18next.t("views.comment.create.success"));
  reply.redirect(app.reverse("article", { id: article.id }));
  return reply;
});
```

Детали:

- `name: "articleComments"` нужен для `it.route('articleComments', ...)` в форме и
  для `app.reverse`; `reversePlugin` регистрирует имена через `onRoute`;
- форма отправляется обычным POST, `@hexlet/fastify-method-override` не нужен;
- после ошибки рендерим ту же страницу со статусом 422 и сохранённым вводом;
- после успеха — redirect (PRG), чтобы F5 не создавал дубль.

## 5. Шаблоны

### `server/views/mixins/textarea.eta`

Миксин сейчас жёстко берёт подпись `views.article.${propertyName}.label`.
Добавить необязательный параметр, не меняя поведение статей:

```eta
const labelKey = it.labelKey ?? `views.article.${it.propertyName}.label`;
...
<label ...><%= it.t(labelKey) %></label>
```

### `server/views/articles/show.eta`

```eta
<% layout("../layouts/application", { header: it.article.title }) %>
<%~ include("../mixins/article", { content: it.article.content }) %>

<section class="mt-10">
  <h2 class="mb-4 text-2xl font-bold"><%= it.t('views.comments.index.header') %></h2>

  <% if (it.articleComments.length === 0) { %>
  <p class="text-gray-600"><%= it.t('views.comments.index.empty') %></p>
  <% } else { %>
  <ul class="space-y-4">
    <% it.articleComments.forEach((comment) => { %>
    <li class="rounded border border-gray-200 p-4">
      <p class="whitespace-pre-line"><%= comment.content %></p>
      <p class="mt-2 text-sm text-gray-500"><%= it.formatDate(comment.createdAt) %></p>
    </li>
    <% }) %>
  </ul>
  <% } %>

  <form class="mt-6" action="<%= it.route('articleComments', { id: it.article.id }) %>" method="post">
    <%~ include("../mixins/textarea", {
      entity: it.comment,
      propertyName: 'content',
      labelKey: 'views.comments.form.content.label',
      placeholder: it.t('views.comments.form.content.placeholder'),
      errors: it.errors,
      rows: 4,
    }) %>
    <%~ include("../mixins/submit", { value: it.t('views.comments.form.submit') }) %>
  </form>
</section>
```

`<%= ... %>` в Eta экранирует HTML, поэтому `<script>` в комментарии выводится
текстом. `whitespace-pre-line` сохраняет переносы строк без отдельного миксина
разбиения по `\n` (как в `mixins/article.eta`).

Если валидация упала, `it.errors` заполнен и миксин `textarea` покажет сообщение
под полем — тот же механизм, что у статей.

## 6. Переводы

`server/locales/en.js`:

```js
views: {
  comments: {
    index: { header: "Comments", empty: "No comments yet" },
    form: {
      submit: "Add comment",
      content: { label: "Comment", placeholder: "Write a comment" },
    },
  },
  comment: {
    create: { success: "Comment was added", error: "Failed to add comment" },
  },
}
```

`server/locales/ru.js` — те же ключи:

```js
views: {
  comments: {
    index: { header: "Комментарии", empty: "Комментариев пока нет" },
    form: {
      submit: "Добавить комментарий",
      content: { label: "Комментарий", placeholder: "Напишите комментарий" },
    },
  },
  comment: {
    create: { success: "Комментарий добавлен", error: "Не удалось добавить комментарий" },
  },
}
```

Ключи кладём в `views.*`, как у статей: именно оттуда их читают шаблоны и
флеш-сообщения. Устаревшие `flash.articles` (en) и `flash.session` (ru) не
трогаем — это отдельная уборка.

Активный язык по-прежнему `en` (`lng: "en"`), `ru` — фолбэк; переключателя
языка в проекте нет.

## 7. CSS

Правок нет. Tailwind 4 сканирует `server/views` через `@source "../server/views"`
в `src/styles.css`, новые классы попадут в `dist/main.css` после
`make build` / `vite build --watch`.

## 8. Тесты

Файл: `__tests__/comments.test.js` (отдельный от `app.test.js`, стиль тот же).
`vitest.config.js` уже задаёт `environment: "node"`, `setupFiles:
["dotenv/config"]`, `fileParallelism: false`; `NODE_ENV=test` даёт in-memory
PGlite, а `reversePlugin` держит реестр на инстансе — второй файл с новым
инстансом безопасен.

Сценарии:

1. `GET /articles/:id` содержит форму комментария (`action` с
   `/articles/<id>/comments`) и пустой список.
2. `POST /articles/:id/comments` с `payload: { data: { content: "..." } }`
   отвечает 302 и редиректит на `/articles/<id>`.
3. После создания `GET /articles/:id` содержит текст комментария.
4. Комментарий статьи A не виден на странице статьи B.
5. Пустой `content` → 422, в теле есть сообщение об ошибке, в БД записи нет.
6. `POST` на `/articles/999999/comments` → 404.
7. Экранирование: `content: "<script>alert(1)</script>"` не даёт подстроку
   `<script>` в HTML-ответе (ожидаем `&lt;script&gt;`).
8. Удаление статьи удаляет её комментарии (проверка каскада): создать статью и
   комментарий, `DELETE` статью, `select` из `comments` пуст. Если каскад
   проверять не хочется в этом же файле — минимум проверить, что миграция прошла
   и таблица доступна.

Проверка вставки — через `app.db.select().from(comments)` и существующие
хелперы `findArticle`/`findArticleById` (вынести в `__tests__/helpers/` нельзя:
каталог исключён в конфиге Vitest, поэтому локальные функции в файле).

## 9. Документация

В `README.md` добавить одну строку в описание («статьи и комментарии») и
упомянуть, что комментарии входят в демо. Отдельных команд и переменных
окружения не появляется.

## 10. Порядок выполнения

1. `db/schema/index.js` — таблица `comments`.
2. `pnpm run db:generate`, проверить SQL и meta, закоммитить миграцию.
3. `server/validators/errors.js` + правка `article.js` на общий `formatErrors`.
4. `server/validators/comment.js`.
5. `server/routes/articles.js` — `listComments`, изменённый `GET /articles/:id`,
   новый `POST /articles/:id/comments`.
6. `server/views/mixins/textarea.eta` — `labelKey`.
7. `server/views/articles/show.eta` — список и форма.
8. Локали `en.js` / `ru.js`.
9. `__tests__/comments.test.js`.
10. `README.md`.

## 11. Проверка

```bash
pnpm install          # если node_modules нет; нужен Node >= 26 (mise)
pnpm run db:generate  # уже выполнен на шаге 2, повторно ничего не создаёт
make lint             # oxlint + oxfmt --check
make test             # NODE_ENV=test vitest run
make build            # dist/main.css со стилями новых классов
make dev              # ручная проверка: /articles/new -> /articles/:id -> форма
```

Ручной сценарий: создать статью, открыть её, отправить пустую форму (видно
сообщение, статус 422), отправить текст (302, комментарий в списке), обновить
страницу (комментарий на месте, дубля нет), удалить статью (комментарии уходят
каскадом).

## 12. Риски и краевые случаи

- **Относительный путь миграций**: `./db/migrations` — приложение и тесты
  запускаются только из корня репозитория.
- **Статья не найдена**: в текущем коде `GET /articles/:id` рендерит шаблон с
  `article = null` и падает 500. В рамках плана добавляем `reply.callNotFound()`
  в изменяемый маршрут; тот же фикс нужен для `/articles/:id/edit` — можно
  сделать сразу или отдельной задачей.
- **Каскад**: `ON DELETE CASCADE` удаляет комментарии вместе со статьёй;
  в `destroyArticle` ошибок не добавляет.
- **Дубли**: защита — redirect после POST (PRG), без неё F5 создаёт копии.
- **XSS**: только экранированный вывод `<%=`, никакого `%~` для пользовательского
  текста.
- **Длинный текст**: ограничения длины нет; для демо приемлемо, при желании
  добавить `.max(5000)` в валидатор.
- **Нет автора и времени в списке?** Время выводим, автора нет — если появится
  требование, добавляется колонка `author text NOT NULL` + поле в форме и в
  `pick()` валидатора, миграция `0002`.
- **Язык**: интерфейс остаётся английским (`lng: "en"`), русские ключи — фолбэк.

## 13. Необязательные продолжения

- удаление комментария (POST + `_method=delete`, как у статей);
- имя автора;
- пагинация и «показать ещё»;
- счётчик комментариев в списке статей;
- фикс 500 → 404 для `GET /articles/:id/edit`.
