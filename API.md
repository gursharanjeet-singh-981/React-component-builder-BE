# API Documentation

## Swagger / OpenAPI

Start the backend with `npm run server`, then open:

- **Interactive Swagger UI:** <http://localhost:3001/api/docs/>
- **OpenAPI 3.0 JSON:** <http://localhost:3001/api/openapi.json>

Use your configured port or deployed backend host instead of `localhost:3001`
when applicable. Swagger UI sends requests to the same host that serves the
documentation. Expand an operation and select **Try it out** to call the API.
These calls use the real database, including creates, updates, and deletes.
Use **Authorize** with a bearer token before trying project, theme, page, or component
operations.

Frontend developers can import the JSON URL into Postman or an OpenAPI client
generator. Create a project and theme first, then use their IDs when creating
pages that belong to that project.

The contract is maintained in `server/src/openapi.js`. Update it alongside
route changes. It documents all health, project, theme, page, component, media, and integration
operations in `server/src`, including request/response schemas, examples,
filters, status codes, and validation rules. The documentation routes
themselves are not business operations in the contract.

### Editable builder page generation

`POST /api/generate-from-prompt` creates a native, editable Component Builder
layout from a text prompt, optionally guided by uploaded desktop and mobile
design images. It does not save or publish the page. The endpoint uses the
backend's `GEMINI_API_KEY` and does not accept or return JSX.

Request:

```json
{
  "prompt": "Create a warm landing page for a neighborhood coffee house."
}
```

Prompts are limited to 4,000 characters. Send either a `prompt` or a
`desktopImage`; an optional prompt can guide image-based generation. Successful
responses contain a `data.name` and `data.rows` value that can be imported into
the Component Builder:

```json
{
  "success": true,
  "data": {
    "name": "Coffee House",
    "rows": [
      {
        "cols": [
          {
            "flex": 1,
            "elements": [
              {
                "type": "hero",
                "title": "Good mornings start here",
                "subtitle": "Coffee, baked fresh every day."
              }
            ]
          }
        ]
      }
    ]
  }
}
```

Invalid prompts return HTTP 400. Missing Gemini configuration returns HTTP 500;
generation or invalid Gemini output returns HTTP 502 (or Gemini's rate-limit
status when available).

To generate from a design image, include `desktopImage` and optionally
`mobileImage` and `pageName`. Image objects use base64 `data` and a `mime_type`
(`image/png`, `image/jpeg`, or `image/webp`):

```json
{
  "pageName": "Coffee House",
  "desktopImage": {
    "data": "<base64 image data>",
    "mime_type": "image/png"
  },
  "mobileImage": {
    "data": "<base64 image data>",
    "mime_type": "image/jpeg"
  }
}
```

Uploaded images are sent to Gemini for generation and are not saved by this
endpoint.

### Existing page review

`POST /api/analyze-page` reviews the current page structure, visible text, and
theme settings with Gemini and returns up to eight advisory findings. Include a
`prompt` and optional recent `conversation` to use it as a contextual follow-up
assistant for the current page. It requires a signed-in user's bearer token.
The request is limited to 40 rows and 120,000 characters. Page content and
prompts are sent to Gemini; this endpoint does not modify or save the page.

Omit `prompt` to run a review. For follow-up edits, include the user's prompt,
the original generation brief if available, and up to eight recent chat turns.
Successful responses return
`{ "success": true, "data": { "message": "...", "findings": [...] } }`.
Each finding may also include a safe, allowlisted `change` with the target
element, property, current value, and suggested value. The builder presents
those edits for review and requires explicit confirmation before applying them.

The Express API runs on `http://localhost:3001` by default. Set `PORT` to
change the port. All endpoints are prefixed with `/api`, use JSON request and
response bodies, and return errors in this format:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "A human-readable explanation."
  }
}
```

Successful resource responses use `{ "data": ... }`; list endpoints return
`{ "data": [...] }`. Delete endpoints return `204 No Content`.

## Authentication

Authentication uses email and password. Users can access only the themes and
pages they own. Health checks and API documentation remain public. Attempts to
read, modify, publish, or delete another user's resource return `404 NOT_FOUND`,
just like a resource that does not exist.

Set `JWT_SECRET` in the server environment to a random secret of at least 32
bytes. For example, generate one with
`node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"`.
Keep it private and use the same value across backend instances.

Configure SMTP and the frontend origin to enable password reset:

```env
APP_BASE_URL=https://app.example.com
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=your-smtp-username
SMTP_PASS=your-smtp-password
SMTP_FROM=Compify <no-reply@example.com>
```

Keep SMTP credentials server-side. The reset email link expires after 30
minutes, is single-use, and can be requested once per account per minute.

### `POST /api/auth/register`

Creates an account and returns a bearer access token. Email addresses are
trimmed and stored in lowercase. Passwords must be non-empty; no minimum
length, maximum length, or complexity rules are enforced.

```json
{
  "email": "user@example.com",
  "password": "strong-password"
}
```

The `201` response contains `data.user`, `data.accessToken`,
`data.tokenType` (`Bearer`), and `data.expiresIn` (seconds). A duplicate email
returns `409 CONFLICT`.

### `POST /api/auth/login`

Accepts the same email/password body and returns the same token response.
Incorrect credentials return `401 INVALID_CREDENTIALS`.

### `POST /api/auth/forgot-password`

Requests a password reset email:

```json
{
  "email": "user@example.com"
}
```

Returns `202` with the same generic message whether or not the email belongs to
an account. Configure SMTP settings above; incomplete settings return
`503 EMAIL_NOT_CONFIGURED`. SMTP delivery failures return
`503 EMAIL_DELIVERY_FAILED`.

### `POST /api/auth/reset-password`

Consumes the single-use token from the email and updates the account password:

```json
{
  "token": "<token-from-reset-link>",
  "password": "a-new-password"
}
```

Passwords must be non-empty and no more than 256 characters. Expired, invalid,
or previously used tokens return `400 INVALID_RESET_TOKEN`. After a successful
reset, sign in with the new password using `POST /api/auth/login`.

### `GET /api/auth/me`

Returns the current user. Send the token in the request header:

```text
Authorization: Bearer <accessToken>
```

### `PATCH /api/auth/me`

Updates the authenticated user's profile. Send one or both fields:

```json
{
  "name": "Alex Morgan",
  "profileImage": "data:image/png;base64,..."
}
```

Names must contain non-whitespace text and be at most 80 characters. Supported
profile images are PNG, JPEG, and WebP files up to 2 MB, sent as data URLs.
Set `profileImage` to `null` to remove the current image. The response contains
the updated user in `data.user`.

Access tokens expire after one hour. There is no refresh or logout endpoint;
clients should log in again after expiration.

## Health

### `GET /api/health`

Checks the database connection.

- `200`: `{ "status": "ok", "database": "connected", ... }`
- `503`: `{ "status": "error", "database": "unavailable", ... }`

## Themes

All theme and page operations require a valid bearer token.

### `GET /api/themes`

Lists the authenticated user's themes, newest first. Each theme includes
`_count.pages`. Theme slugs are unique per user.

### `POST /api/themes`

Creates a theme.

Required body:

```json
{
  "name": "Brand",
  "slug": "brand",
  "configJson": {
    "colors": {
      "primary": "#0055aa"
    }
  }
}
```

### `GET /api/themes/:id`

Gets one theme by its ID, including `_count.pages`.

### `PATCH /api/themes/:id`

Updates any subset of `name`, `slug`, and `configJson` on a theme owned by the
authenticated user. At least one field is required. `configJson` must be a
JSON object or array.

### `DELETE /api/themes/:id`

Deletes a theme owned by the authenticated user if it has no pages. Returns
`404 NOT_FOUND` for another user's theme and `409 CONFLICT` while pages still
reference it (`onDelete: Restrict`).

## Projects

Projects group pages that are built and deployed together. All project
operations are scoped to the authenticated user.

### `GET /api/projects`

Lists projects with page counts and the latest deployment result.

### `POST /api/projects`

Creates a project. Names must be unique per user. Slugs must be lowercase
letters and numbers separated by single hyphens, with a maximum length of 63.

```json
{
  "name": "Marketing Website",
  "slug": "marketing-website"
}
```

### `GET /api/projects/:id`

Returns a project and all its pages, including page content and the latest
deployment details.

### `PATCH /api/projects/:id`

Updates the project's `name` and/or `slug`.

### `DELETE /api/projects/:id`

Deletes an empty project. Projects with pages cannot be deleted; move or delete
their pages first.

## Pages

### `GET /api/pages`

Lists the authenticated user's pages, newest first. Optionally filter with
`themeId` and/or `status`:

```text
GET /api/pages?themeId=<theme-id>&status=PUBLISHED
```

Valid statuses are `DRAFT` and `PUBLISHED`. Each result includes its theme's
`id`, `name`, and `slug`, plus its project summary when it belongs to a project.

### `POST /api/pages`

Creates a page owned by the authenticated user. The referenced theme must
belong to that same user; a missing or other user's theme returns
`404 NOT_FOUND`. Set the optional `projectId` to associate the page with a
project owned by that same user. Page slugs are unique within each project;
standalone page slugs remain unique per user.

Required body:

```json
{
  "name": "Home",
  "slug": "home",
  "themeId": "<theme-id>",
  "projectId": "<optional-project-id>",
  "contentJson": {
    "sections": []
  },
  "status": "DRAFT"
}
```

`status` is optional and defaults to `DRAFT`. `contentJson` must be a JSON
object or array. New pages start at version `1` and create an initial history
snapshot. `versionSource` is optional and defaults to `BUILDER`; use `PROMPT`
for prompt-generated content or `AI_ASSISTANT` for changes proposed by the
builder assistant. An optional `sourcePrompt` (maximum 4,000 characters) is
retained with AI revisions.

### `GET /api/pages/:id`

Gets one page by its ID, including its theme's `id`, `name`, and `slug`.

### `PATCH /api/pages/:id`

Updates any subset of `name`, `slug`, `themeId`, `projectId`, `contentJson`, and `status` on
a page owned by the authenticated user. Any replacement theme or project must also belong
to that user. Set `projectId` to `null` to remove the page from its project. At least one field is required. Updating `contentJson` increments
`version` and records a content snapshot. `versionSource` may be `PROMPT`,
`AI_ASSISTANT`, or `BUILDER` (default); `sourcePrompt` is optional and is
retained only with AI sources. Other field updates do not create a revision.

### `GET /api/pages/:id/versions`

Returns the page's saved content snapshots, newest version first. Each revision
includes its JSON content, source (`PROMPT`, `AI_ASSISTANT`, `BUILDER`,
`RESTORE`, or `LEGACY`), optional source prompt, and timestamp. The history
migration adds one `LEGACY` snapshot for each existing page at its current
version; states from before the migration cannot be reconstructed.

### `POST /api/pages/:id/versions/:version/restore`

Restores the selected version's content and records the result as a new
`RESTORE` revision. The current version number always increases; restoring
does not delete or overwrite any history entries. The response is the updated
page.

### `POST /api/pages/:id/publish`

Sets the authenticated user's page status to `PUBLISHED`.

### `DELETE /api/pages/:id`

Deletes a page owned by the authenticated user.

## Components

All component operations require a valid bearer token and are scoped to the
authenticated user.

### `GET /api/components`

Lists the authenticated user's saved components, most recently updated first.

### `POST /api/components`

Saves a reusable component.

Required body:

```json
{
  "name": "Hero Banner",
  "contentJson": {
    "rows": []
  }
}
```

`name` must contain non-whitespace text. `contentJson` must be a JSON object or
array. New components start at version `1`.

### `GET /api/components/:id`

Retrieves one saved component owned by the authenticated user.

### `PATCH /api/components/:id`

Updates any subset of `name` and `contentJson`. At least one field is required.
Updating `contentJson` increments `version`; renaming alone does not.

### `DELETE /api/components/:id`

Deletes a saved component owned by the authenticated user.

## Vercel integration

Integration operations use the user's normal bearer token. The backend stores
Vercel credentials encrypted with AES-256-GCM; configure
`INTEGRATION_TOKEN_ENCRYPTION_KEY` with a Base64-encoded random 32-byte key.
Credentials are never sent to or stored in the browser. Use HTTPS outside
local development.

### Token settings and connections

- `GET /api/integrations/connections` returns the connected Vercel account name,
  never credentials.
- `DELETE /api/integrations/:provider` removes the authenticated user's saved
  Vercel token.
- `GET /api/integrations/publishing-results/:documentId` returns that
  authenticated user's saved deployment details for a Builder document, or
  `null` when the document has not been deployed. Add `?refresh=true` to
  refresh an in-progress deployment from Vercel or retrieve missing details
  for an already failed deployment. Relevant build-log lines are saved with
  the latest status.
- `PUT /api/integrations/publishing-results/:documentId` stores deployment
  metadata in the database. Records are isolated by user and Builder document
  ID; provider credentials are not included.

`PUT /api/integrations/credentials/:provider` validates and securely saves a
Vercel personal access token. The only supported provider is `vercel`. The
response returns the provider and account name only; the secret is never
returned. The Settings page submits this request over HTTPS.

### `POST /api/integrations/vercel/deploy`

Creates a Vercel project if needed and starts a production deployment by
uploading the generated project files directly. The project is deployed from
the current Builder content without requiring a source-code repository.
Requires a connected Vercel account:

```json
{
  "name": "my-generated-page",
  "pageName": "MyPage",
  "jsx": "function MyPage() { return <main>Hello</main> }\\nexport default MyPage;"
}
```

The `202` response contains the Vercel project ID, deployment ID and state, and
the deployment URL when Vercel returns it immediately. A queued deployment may
not yet have a URL; open the Vercel dashboard to follow its build status.
The deployment uses a Vite/React/Tailwind scaffold and the generated JSX as
`src/GeneratedPage.jsx`. JSX must be no larger than 1 MB.

The deployment returns `502 INTEGRATION_ERROR` when Vercel rejects a request.

### `POST /api/integrations/vercel/deploy-project`

Builds all pages in a project into one Vite/React deployment with a route per
page. The project is created in Vercel on its first deployment and reused for
later deployments. Project pages need saved content before they can be
deployed. The backend verifies that every current project page appears exactly
once and that every page slug is route-safe; JSX is limited to 1 MB per page
and 4 MB total.

```json
{
  "projectId": "<project-id>",
  "pages": [
    { "pageId": "<home-page-id>", "jsx": "export default function Home() { return <main>Home</main> }" },
    { "pageId": "<about-page-id>", "jsx": "export default function About() { return <main>About</main> }" }
  ]
}
```

`/` opens the page with slug `home`, or the first page when no `home` page
exists. Other pages are available at `/<slug>`. The latest deployment result
and Vercel project ID are saved to the project record. If Vercel rejects the
deployment request, the failure message is saved there as well.

The project dashboard checks queued deployments until Vercel reports a final
state. The latest status and any provider error message/code are saved to the
project record. On failure, the status refresh also retrieves a bounded excerpt
of relevant Vercel build-log lines when available. Retry a failed deployment
by calling this endpoint again with the current complete set of project pages.

### `GET /api/integrations/vercel/projects/:projectId/deployment-status`

Refreshes the latest deployment's state and failure details from Vercel for an
owned project. Requires a connected Vercel account and returns the saved
deployment result, including `deploymentError` and `deploymentErrorCode` when
Vercel reports an error or cancellation. The endpoint returns `409` if the
project has no deployment ID to check. Failure details include a short,
filtered build-log excerpt when Vercel provides one.

### `GET /api/integrations/vercel/deployments/:deploymentId/logs`

Returns the full Vercel event/build log for the latest deployment on a
user-owned project or Builder document. Pass exactly one owner reference:
`?projectId=<project-id>` or `?documentId=<builder-document-id>`. The endpoint
checks that the deployment ID matches the saved record and fetches logs only
when requested; full logs are not stored in the database.

## Media assets

Media endpoints require a valid bearer token. Images are stored in the database
and scoped to the authenticated user. Folder paths are retained as relative
paths (for example, `Brand/Logos`). In the dashboard's Media tab, choose
**New folder** to create an empty folder, then select it before choosing
**Upload images** to upload files into it. **Upload folder** imports a
directory tree and retains its relative structure.

Supported formats are PNG, JPEG, GIF, WebP, and AVIF, up to 7 MB per image.
The API validates both the declared format and image signature.

### `GET /api/media`

Lists the authenticated user's images, including `id`, `name`, `folderPath`,
`mimeType`, `size`, and `createdAt`. Image bytes are not included in this
metadata response.

### `POST /api/media`

Creates an image asset. `folderPath` is optional and defaults to the root
folder. Send Base64 image bytes in `contentBase64`:

```json
{
  "name": "hero.png",
  "folderPath": "Brand/Images",
  "mimeType": "image/png",
  "contentBase64": "iVBORw0KGgo..."
}
```

### `GET /api/media/folders`

Lists the authenticated user's folders, including folders that do not contain
images yet. Each result includes `id`, `name`, `path`, and `createdAt`.

### `POST /api/media/folders`

Creates an empty folder. `parentPath` is optional; when provided, it must
identify an existing folder owned by the authenticated user:

```json
{
  "name": "Product photos",
  "parentPath": "Brand"
}
```

Folder names must be at most 100 characters and cannot contain path separators.
Folder paths are unique per user.

### `GET /api/media/:id/content`

Returns the original image bytes with the validated image MIME type. The
authenticated user must own the asset.

### `DELETE /api/media/:id`

Deletes an image asset owned by the authenticated user.

## Common status codes

| Status | Meaning |
| --- | --- |
| `200` | Request succeeded |
| `201` | Resource created |
| `204` | Resource deleted |
| `400` | Invalid JSON, invalid field, or missing required field |
| `401` | Missing, invalid, or expired access token (or invalid login credentials) |
| `404` | Resource or API endpoint not found |
| `409` | Duplicate slug, missing referenced theme, or restricted delete |
| `413` | Request body exceeds 10 MB or an image exceeds 7 MB |
| `503` | Database unavailable for the health check |
| `500` | Unexpected server error |

## Database setup and migrations

1. Set `DATABASE_URL` in the project-root `.env` file.
2. Set `JWT_SECRET` to a random secret of at least 32 bytes.
3. Configure `INTEGRATION_TOKEN_ENCRYPTION_KEY` with a Base64-encoded random
   32-byte key. Generate it with
   `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"`.
   Keep this key stable or previously saved tokens cannot be decrypted. Keep
   all credentials server-side; never use a `VITE_` prefix.
4. For PostgreSQL providers requiring a custom CA, set `DATABASE_CA_BASE64` to
   the Base64-encoded PEM. The API verifies the server certificate and hostname
   when this value is set. It is optional for local databases.
5. Generate Prisma Client with `npm run db:generate`.
6. Apply committed migrations with `npm run db:deploy`.
7. Start the API with `npm run server`.

The user-scoping migration leaves pre-existing themes and pages unassigned
(`userId` is null), so they are not visible through the API. Their records are
preserved; assign them to the appropriate user through a trusted, reviewed
data migration if they need to be retained as user-owned resources.

The Prisma schema is in `prisma/schema.prisma`. Do not expose database
credentials through `VITE_`-prefixed variables.
