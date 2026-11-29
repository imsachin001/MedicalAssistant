# MedicalAI

MedicalAI is a web-based medical information assistant. Users can sign in, ask health-related questions in a conversational interface, and revisit saved chat sessions. For medical questions, the backend retrieves relevant passages from an indexed PDF collection and supplies them to the language model as context.

> **Medical disclaimer:** Responses are AI-generated educational information and may be inaccurate or incomplete. This application does not diagnose, treat, or prevent disease and is not a substitute for advice from a qualified healthcare professional. Do not use it for emergencies. Contact local emergency services for an urgent situation.

## Features

- React single-page web client with a chat interface and session sidebar.
- Google sign-in in the current client; the API also implements email/password signup and login.
- JWT-protected chat and user-session endpoints.
- Health-intent and route classification, including medical follow-ups, urgent situations, greetings, and unrelated questions.
- Retrieval-augmented medical answers using PDF documents, text embeddings, and Pinecone vector search.
- Chat history stored in MongoDB and scoped to the signed-in user.
- Server logs include response model, route/type, retrieved passage count, and source filenames. Source metadata is not shown beneath chat responses.

## Technology

| Area | Technology |
| --- | --- |
| Client | React 18, Vite |
| API | Node.js, Express |
| Authentication | Google OAuth / Google Identity Services, JWT, bcrypt |
| Chat persistence | MongoDB with Mongoose |
| LLM | Groq Chat Completions API; defaults to `openai/gpt-oss-120b` |
| Embeddings | `Xenova/all-MiniLM-L6-v2` via Transformers.js (384 dimensions) |
| Vector search | Pinecone |
| Source documents | PDFs in `server/docs/` |

## Architecture and request workflow

```text
Browser (React/Vite)
  ├─ signs in and stores the JWT in local storage
  └─ sends chat requests with Authorization: Bearer <token>
       ↓
Express API
  ├─ verifies JWT and identifies the user
  ├─ asks Groq to classify the message and resolve follow-ups
  ├─ for medical/follow-up routes:
  │    ├─ embeds the search query
  │    ├─ retrieves matching passages from Pinecone
  │    └─ asks Groq to generate a concise, grounded answer
  ├─ logs response metadata to the server terminal
  └─ saves the user and assistant messages to MongoDB
       ↓
Browser renders the answer and refreshes the session list
```

For health-related messages, the API requests up to 10 Pinecone matches, then supplies up to 6 matches that contain text to the answer-generation prompt. Queries classified as greetings, general conversation, emergencies, or unrelated requests receive a direct response from the classifier and skip medical-document retrieval. The application uses recent conversation history to understand follow-up questions.

The embedding model is loaded lazily by the API when first needed. PDF ingestion creates or checks the Pinecone index and stores each text chunk with its source filename and section metadata.

## Prerequisites

- Node.js and npm.
- MongoDB, running locally or available through a connection URI.
- A Groq API key.
- A Pinecone account and API key.
- Google OAuth credentials if Google sign-in is required.

## Local setup

### 1. Configure the server

From the repository root, copy the example environment file and edit the copy:

```powershell
Copy-Item server\.env.example server\.env
```

Set at least the following values in `server/.env`:

| Variable | Purpose |
| --- | --- |
| `GROQ_API_KEY` | Required for classification and answer generation. |
| `GROQ_MODEL` | Model name; defaults in code to `openai/gpt-oss-120b`. |
| `PINECONE_API_KEY` | Required for vector search and ingestion. |
| `PINECONE_INDEX_NAME` | Pinecone index name; defaults to `medical-knowledge`. |
| `MONGODB_URI` | MongoDB connection string; defaults to `mongodb://localhost:27017/medicalai`. |
| `JWT_SECRET` | Required secret used to sign and verify authentication tokens. Use a long, random value. |
| `PORT` | API port; defaults to `5000`. |
| `NODE_ENV` | Use `development` locally. Set to `production` for deployment. |
| `CLIENT_ORIGIN` | Optional frontend origin used by OAuth redirects and CORS. |

Pinecone index creation defaults are `PINECONE_CLOUD=aws` and `PINECONE_REGION=us-east-1`. The active embedding model produces 384-dimensional vectors; an existing index with a different dimension will not work with this ingestion pipeline.

Google sign-in is optional. Configure the following server variables when enabling it:

- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET` for the redirect flow
- `GOOGLE_REDIRECT_URI` for the OAuth callback; defaults to `http://localhost:5000/api/auth/google/callback`

### 2. Configure the client

Copy the client example environment file:

```powershell
Copy-Item client\.env.example client\.env
```

Set:

| Variable | Purpose |
| --- | --- |
| `VITE_API_URL` | Backend base URL; defaults to `http://localhost:5000`. |
| `VITE_GOOGLE_CLIENT_ID` | Google Identity Services client ID for the rendered sign-in button. |
| `VITE_GOOGLE_REDIRECT_ENABLED` | Set to `true` to show the server-side Google redirect sign-in option. |

Vite exposes `VITE_*` values to the browser bundle. Do not put API keys, OAuth client secrets, or other private credentials in client environment variables.

### 3. Install dependencies

```powershell
npm --prefix server install
npm --prefix client install
```

### 4. Start the API and client

Make sure MongoDB is reachable, then start each application in its own terminal from the repository root.

**Terminal 1 — API:**

```powershell
npm --prefix server run dev
```

The API listens on `http://localhost:5000` by default. Its root health response is available at `GET /`.

**Terminal 2 — client:**

```powershell
npm --prefix client run dev
```

Vite prints the local client URL, normally `http://localhost:5173`. The server allows this origin by default.

## Adding and indexing medical PDFs

1. Place PDF files that you are authorized to use in `server/docs/`.
2. Ensure `PINECONE_API_KEY` and the desired index settings are set in `server/.env`.
3. Run ingestion from the repository root:

   ```powershell
   npm --prefix server run ingest
   ```

The ingestion script extracts text from each PDF, splits it into chunks of approximately 800 characters, generates embeddings, and upserts the vectors and metadata to Pinecone in batches. It creates the index if it does not exist. Re-running ingestion upserts vectors using IDs based on the PDF filename and chunk number; if a source PDF changes substantially, review the old vectors in Pinecone to ensure stale chunks are removed.

Ingestion and normal chat queries use the same local Transformers.js embedding model. The first run may take longer while the model is downloaded and initialized.

## Using the application

1. Open the Vite client.
2. Sign in with Google. The backend also has email/password endpoints, but the current client sign-in screen exposes Google sign-in.
3. Start a new chat or choose a saved session from the sidebar.
4. Ask a health question in the chat input. Medical questions and health-related follow-ups are searched against Pinecone before an answer is generated.
5. Each successful exchange is saved to MongoDB. Start a new chat to begin a separate conversation.
6. To inspect retrieval and response details, check the API terminal logs. The UI displays the answer without the model/source metadata footer.

## API reference

The API base URL is `http://localhost:5000` by default. Protected routes require:

```http
Authorization: Bearer <jwt>
```

### Authentication

| Method | Path | Access | Description |
| --- | --- | --- | --- |
| `POST` | `/api/auth/signup` | Public | Create an email/password account. Requires `name`, `email`, and `password` (at least 8 characters). |
| `POST` | `/api/auth/login` | Public | Sign in with `email` and `password`. |
| `POST` | `/api/auth/google` | Public | Verify a Google Identity Services credential; requires `credential`. |
| `GET` | `/api/auth/google/redirect` | Public | Begin the server-side Google OAuth redirect flow. |
| `GET` | `/api/auth/google/callback` | Public | OAuth callback configured as the redirect URI. |
| `GET` | `/api/auth/me` | Protected | Return the current authenticated user. |

Successful signup/login/Google authentication returns a JWT and public user details. Tokens expire after seven days.

### Chat

| Method | Path | Access | Description |
| --- | --- | --- | --- |
| `GET` | `/api/chat` | Protected | Chat API status message. |
| `POST` | `/api/chat` | Protected | Classify a message, optionally retrieve medical context, generate a response, and save the exchange. |
| `GET` | `/api/chat/sessions` | Protected | List the signed-in user's chat sessions, newest first. |
| `GET` | `/api/chat/sessions/:id` | Protected | Load a session belonging to the signed-in user. |

Example chat request:

```json
{
  "message": "What are common symptoms of dehydration?",
  "history": [],
  "sessionId": null
}
```

`history` is optional and may contain prior `{ "role": "user" | "assistant", "text": "..." }` messages. `sessionId` is optional; omit it or send `null` to create a session. The response includes `answer`, `sessionId`, `intent`, and `context_count`.

## Project layout

```text
.
├── client/
│   ├── src/
│   │   ├── components/       # Navigation, session sidebar, FAQ, testimonials
│   │   └── pages/            # Home, assistant, authentication UI
│   └── .env.example
├── server/
│   ├── docs/                 # PDF source documents for ingestion
│   ├── src/
│   │   ├── middleware/       # JWT authentication
│   │   ├── models/           # User, chat session, dialogue state
│   │   ├── routes/           # Authentication and chat API
│   │   ├── query.js          # Active Groq + Pinecone chat pipeline
│   │   └── ingest.js         # PDF-to-Pinecone ingestion command
│   ├── server.js             # Express app and database startup
│   └── .env.example
└── README.md
```

The repository also contains additional and legacy RAG/medical-bot modules. The current HTTP chat route imports `server/src/query.js`; `server/src/ingest.js` is the package's configured ingestion script.

## Scripts

| Command | Description |
| --- | --- |
| `npm --prefix server run dev` | Start the API with Nodemon. |
| `npm --prefix server start` | Start the API without Nodemon. |
| `npm --prefix server run ingest` | Index PDFs from `server/docs/` in Pinecone. |
| `npm --prefix client run dev` | Start the Vite development server. |
| `npm --prefix client run build` | Create the client production build in `client/dist/`. |
| `npm --prefix client run preview` | Preview the production client build. |

The client `test` script is currently a placeholder and does not run an automated test suite.

## Troubleshooting

- **API cannot connect to MongoDB:** Check that MongoDB is running and `MONGODB_URI` is correct.
- **JWT configuration error:** Set `JWT_SECRET` in `server/.env` and restart the API.
- **Groq requests fail:** Check `GROQ_API_KEY`, the configured model name, and the API terminal for provider errors.
- **Pinecone requests fail:** Check `PINECONE_API_KEY`, index name, and network access. Ensure the index dimension is 384.
- **No medical context is returned:** Confirm PDFs were placed in `server/docs/` and ingestion completed successfully. Check the source files and index configured by the server.
- **Google sign-in is unavailable:** Configure matching client/server Google OAuth credentials and the correct redirect URI. Password authentication endpoints are available server-side but are not currently exposed by the client sign-in UI.
- **Browser API requests are blocked:** Confirm `VITE_API_URL` points to the API and that the client origin is allowed by the server's CORS configuration.
