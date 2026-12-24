import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './migrate.ts'

/**
 * Forward-only numbered migrations for `openmanager.sqlite`.
 * Append the next integer version; never edit a migration that has shipped.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'composer_profiles',
    up(database) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS provider_profiles (
          provider_id TEXT PRIMARY KEY NOT NULL,
          agent_info_json TEXT,
          available_models_json TEXT,
          available_modes_json TEXT,
          default_model_id TEXT,
          default_mode_id TEXT,
          updated_at INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS workspace_composer_preferences (
          workspace_id TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          model_id TEXT,
          mode_id TEXT,
          config_values_json TEXT,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (workspace_id, provider_id)
        ) STRICT;
      `)
    },
  },
  {
    version: 2,
    name: 'environment_domain_model',
    up(database) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS environment_metadata (
          singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
          environment_id TEXT NOT NULL UNIQUE,
          label TEXT NOT NULL,
          metadata_json TEXT CHECK (metadata_json IS NULL OR json_valid(metadata_json)),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        ) STRICT;

        CREATE TABLE IF NOT EXISTS authorized_clients (
          client_id TEXT PRIMARY KEY NOT NULL,
          label TEXT NOT NULL,
          credential_hash BLOB NOT NULL UNIQUE,
          scopes_json TEXT NOT NULL CHECK (json_valid(scopes_json)),
          created_at INTEGER NOT NULL,
          last_seen_at INTEGER,
          revoked_at INTEGER
        ) STRICT;

        CREATE TABLE IF NOT EXISTS workspaces (
          workspace_id TEXT PRIMARY KEY NOT NULL,
          name TEXT NOT NULL,
          path TEXT NOT NULL UNIQUE,
          availability TEXT NOT NULL DEFAULT 'available'
            CHECK (availability IN ('available', 'missing', 'inaccessible')),
          metadata_json TEXT CHECK (metadata_json IS NULL OR json_valid(metadata_json)),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        ) STRICT;

        CREATE TABLE IF NOT EXISTS sessions (
          session_id TEXT PRIMARY KEY NOT NULL,
          workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
          parent_session_id TEXT,
          provider_id TEXT NOT NULL,
          provider_session_id TEXT,
          created_by_client_id TEXT REFERENCES authorized_clients(client_id) ON DELETE SET NULL,
          title TEXT,
          title_source TEXT CHECK (
            title_source IS NULL OR title_source IN ('fallback', 'provider', 'user')
          ),
          status TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          FOREIGN KEY (parent_session_id, workspace_id)
            REFERENCES sessions(session_id, workspace_id) ON DELETE CASCADE,
          UNIQUE (session_id, workspace_id),
          UNIQUE (provider_id, provider_session_id)
        ) STRICT;

        CREATE INDEX IF NOT EXISTS sessions_workspace_id_idx ON sessions(workspace_id);
        CREATE INDEX IF NOT EXISTS sessions_parent_session_id_idx ON sessions(parent_session_id);
        CREATE INDEX IF NOT EXISTS sessions_created_by_client_id_idx
          ON sessions(created_by_client_id);

        CREATE TABLE IF NOT EXISTS threads (
          thread_id TEXT PRIMARY KEY NOT NULL,
          session_id TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          provider_thread_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          FOREIGN KEY (session_id, workspace_id)
            REFERENCES sessions(session_id, workspace_id) ON DELETE CASCADE,
          UNIQUE (thread_id, session_id),
          UNIQUE (thread_id, workspace_id),
          UNIQUE (session_id, provider_thread_id)
        ) STRICT;

        CREATE INDEX IF NOT EXISTS threads_session_id_idx ON threads(session_id);

        CREATE TABLE IF NOT EXISTS turns (
          turn_id TEXT PRIMARY KEY NOT NULL,
          thread_id TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          state TEXT NOT NULL
            CHECK (state IN ('running', 'waiting', 'completed', 'interrupted', 'failed')),
          failure_reason TEXT,
          started_at INTEGER NOT NULL,
          finished_at INTEGER,
          updated_at INTEGER NOT NULL,
          FOREIGN KEY (thread_id, workspace_id)
            REFERENCES threads(thread_id, workspace_id) ON DELETE CASCADE,
          UNIQUE (turn_id, thread_id, workspace_id)
        ) STRICT;

        CREATE INDEX IF NOT EXISTS turns_thread_id_idx ON turns(thread_id);

        CREATE TABLE IF NOT EXISTS messages (
          message_id TEXT PRIMARY KEY NOT NULL,
          workspace_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          external_id TEXT,
          role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
          ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
          metadata_json TEXT CHECK (metadata_json IS NULL OR json_valid(metadata_json)),
          is_final INTEGER NOT NULL DEFAULT 0 CHECK (is_final IN (0, 1)),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          FOREIGN KEY (turn_id, thread_id, workspace_id)
            REFERENCES turns(turn_id, thread_id, workspace_id) ON DELETE CASCADE,
          UNIQUE (message_id, workspace_id),
          UNIQUE (thread_id, ordinal),
          UNIQUE (thread_id, external_id)
        ) STRICT;

        CREATE INDEX IF NOT EXISTS messages_turn_id_idx ON messages(turn_id);

        CREATE TABLE IF NOT EXISTS message_parts (
          part_id TEXT PRIMARY KEY NOT NULL,
          message_id TEXT NOT NULL REFERENCES messages(message_id) ON DELETE CASCADE,
          ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
          part_type TEXT NOT NULL,
          content_json TEXT NOT NULL CHECK (json_valid(content_json)),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE (message_id, ordinal)
        ) STRICT;

        CREATE INDEX IF NOT EXISTS message_parts_message_id_idx ON message_parts(message_id);

        CREATE TABLE IF NOT EXISTS interactions (
          interaction_id TEXT PRIMARY KEY NOT NULL,
          turn_id TEXT NOT NULL REFERENCES turns(turn_id) ON DELETE CASCADE,
          kind TEXT NOT NULL CHECK (kind IN ('permission', 'question', 'plan')),
          state TEXT NOT NULL CHECK (state IN ('pending', 'resolved', 'expired', 'cancelled')),
          request_json TEXT NOT NULL CHECK (json_valid(request_json)),
          response_json TEXT CHECK (response_json IS NULL OR json_valid(response_json)),
          resolved_by_client_id TEXT REFERENCES authorized_clients(client_id) ON DELETE SET NULL,
          expires_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          resolved_at INTEGER
        ) STRICT;

        CREATE INDEX IF NOT EXISTS interactions_turn_id_idx ON interactions(turn_id);
        CREATE INDEX IF NOT EXISTS interactions_resolved_by_client_id_idx
          ON interactions(resolved_by_client_id);

        CREATE TABLE IF NOT EXISTS drafts (
          session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          content_json TEXT NOT NULL CHECK (json_valid(content_json)),
          revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
          updated_by_client_id TEXT REFERENCES authorized_clients(client_id) ON DELETE SET NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        ) STRICT;

        CREATE INDEX IF NOT EXISTS drafts_updated_by_client_id_idx
          ON drafts(updated_by_client_id);

        CREATE TABLE IF NOT EXISTS stash_items (
          stash_item_id TEXT PRIMARY KEY NOT NULL,
          workspace_id TEXT REFERENCES workspaces(workspace_id) ON DELETE SET NULL,
          source_session_id TEXT REFERENCES sessions(session_id) ON DELETE SET NULL,
          content_json TEXT NOT NULL CHECK (json_valid(content_json)),
          revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
          created_by_client_id TEXT REFERENCES authorized_clients(client_id) ON DELETE SET NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        ) STRICT;

        CREATE INDEX IF NOT EXISTS stash_items_workspace_id_idx ON stash_items(workspace_id);
        CREATE INDEX IF NOT EXISTS stash_items_source_session_id_idx
          ON stash_items(source_session_id);
        CREATE INDEX IF NOT EXISTS stash_items_created_by_client_id_idx
          ON stash_items(created_by_client_id);

        CREATE TABLE IF NOT EXISTS attachments (
          attachment_id TEXT PRIMARY KEY NOT NULL,
          workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
          message_id TEXT,
          uploaded_by_client_id TEXT REFERENCES authorized_clients(client_id) ON DELETE SET NULL,
          storage_key TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
          metadata_json TEXT CHECK (metadata_json IS NULL OR json_valid(metadata_json)),
          created_at INTEGER NOT NULL,
          FOREIGN KEY (message_id, workspace_id)
            REFERENCES messages(message_id, workspace_id) ON DELETE CASCADE
        ) STRICT;

        CREATE INDEX IF NOT EXISTS attachments_workspace_id_idx ON attachments(workspace_id);
        CREATE INDEX IF NOT EXISTS attachments_message_id_idx ON attachments(message_id);
        CREATE INDEX IF NOT EXISTS attachments_uploaded_by_client_id_idx
          ON attachments(uploaded_by_client_id);

        CREATE TABLE IF NOT EXISTS event_streams (
          scope_key TEXT PRIMARY KEY NOT NULL,
          scope_type TEXT NOT NULL CHECK (scope_type IN ('environment', 'session', 'thread')),
          session_id TEXT REFERENCES sessions(session_id) ON DELETE CASCADE,
          thread_id TEXT,
          epoch TEXT NOT NULL,
          head_sequence INTEGER NOT NULL DEFAULT 0 CHECK (head_sequence >= 0),
          oldest_sequence INTEGER CHECK (oldest_sequence IS NULL OR oldest_sequence >= 1),
          updated_at INTEGER NOT NULL,
          FOREIGN KEY (thread_id, session_id)
            REFERENCES threads(thread_id, session_id) ON DELETE CASCADE,
          CHECK (
            (scope_type = 'environment' AND session_id IS NULL AND thread_id IS NULL) OR
            (scope_type = 'session' AND session_id IS NOT NULL AND thread_id IS NULL) OR
            (scope_type = 'thread' AND session_id IS NOT NULL AND thread_id IS NOT NULL)
          )
        ) STRICT;

        CREATE INDEX IF NOT EXISTS event_streams_session_id_idx ON event_streams(session_id);
        CREATE INDEX IF NOT EXISTS event_streams_thread_id_idx ON event_streams(thread_id);

        CREATE TABLE IF NOT EXISTS event_log (
          scope_key TEXT NOT NULL REFERENCES event_streams(scope_key) ON DELETE CASCADE,
          sequence INTEGER NOT NULL CHECK (sequence >= 1),
          event_id TEXT NOT NULL UNIQUE,
          event_name TEXT NOT NULL,
          event_json TEXT NOT NULL CHECK (json_valid(event_json)),
          created_at INTEGER NOT NULL,
          PRIMARY KEY (scope_key, sequence)
        ) WITHOUT ROWID, STRICT;
      `)
    },
  },
  {
    version: 3,
    name: 'bounded_indexes_and_retention',
    up(database) {
      database.exec(`
        -- Session list for the whole environment, most recent activity first.
        -- Both keyset columns descend so a row-value cursor is one index range.
        CREATE INDEX IF NOT EXISTS sessions_updated_at_idx
          ON sessions(updated_at DESC, session_id DESC);

        -- Session list for one workspace; the composite replaces the plain workspace index.
        DROP INDEX IF EXISTS sessions_workspace_id_idx;
        CREATE INDEX IF NOT EXISTS sessions_workspace_updated_at_idx
          ON sessions(workspace_id, updated_at DESC, session_id DESC);

        -- Threads of a session in creation order, for paginated session history.
        DROP INDEX IF EXISTS threads_session_id_idx;
        CREATE INDEX IF NOT EXISTS threads_session_created_at_idx
          ON threads(session_id, created_at, thread_id);

        -- Turns of a thread in start order; history pages join turn state per message.
        DROP INDEX IF EXISTS turns_thread_id_idx;
        CREATE INDEX IF NOT EXISTS turns_thread_started_at_idx
          ON turns(thread_id, started_at, turn_id);

        -- Age-based retention finds expired rows across every stream without a table scan.
        CREATE INDEX IF NOT EXISTS event_log_created_at_idx
          ON event_log(created_at, scope_key, sequence);

        -- Pruned event IDs keep their cursor and a payload hash so a late retry of a
        -- pruned event still deduplicates instead of being appended and projected again.
        CREATE TABLE IF NOT EXISTS event_id_tombstones (
          event_id TEXT PRIMARY KEY NOT NULL,
          scope_key TEXT NOT NULL REFERENCES event_streams(scope_key) ON DELETE CASCADE,
          sequence INTEGER NOT NULL CHECK (sequence >= 1),
          event_hash BLOB NOT NULL,
          pruned_at INTEGER NOT NULL
        ) WITHOUT ROWID, STRICT;

        CREATE INDEX IF NOT EXISTS event_id_tombstones_scope_key_idx
          ON event_id_tombstones(scope_key);
        CREATE INDEX IF NOT EXISTS event_id_tombstones_pruned_at_idx
          ON event_id_tombstones(pruned_at);
      `)
    },
  },
  {
    version: 4,
    name: 'client_credential_kind_and_expiry',
    up(database) {
      // ALTER TABLE has no IF NOT EXISTS, and a remigration of this version
      // (schema_version reset while the objects exist) must be tolerated.
      const columns = new Set(
        (database.prepare('PRAGMA table_info(authorized_clients)').all() as { name: string }[]).map(
          (column) => column.name,
        ),
      )
      if (!columns.has('kind')) {
        // Who may revoke the row and whether it may carry admin: owner, paired or cloud.
        database.exec(`
          ALTER TABLE authorized_clients
            ADD COLUMN kind TEXT NOT NULL DEFAULT 'paired'
              CHECK (kind IN ('owner', 'paired', 'cloud'))
        `)
      }
      if (!columns.has('expires_at')) {
        // Idle expiry, recomputed on every accepted connection. The default of 0
        // is "already expired": a row inserted without an explicit expiry never
        // authenticates. Rows that predate this column get the 30-day window
        // measured from their last activity.
        database.exec(`
          ALTER TABLE authorized_clients
            ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0;
          UPDATE authorized_clients
          SET expires_at = COALESCE(last_seen_at, created_at) + 2592000000
          WHERE expires_at = 0;
        `)
      }
      // The live owner lookup at startup, newest first, and per-kind listing.
      database.exec(`
        CREATE INDEX IF NOT EXISTS authorized_clients_kind_idx
          ON authorized_clients(kind, revoked_at, created_at);
      `)
    },
  },
  {
    version: 5,
    name: 'audit_events',
    up(database) {
      database.exec(`
        -- Durable security audit (CAL-48). Pre-auth refusals have a null
        -- client_id; the identifier is kept after revoke so T16 can still
        -- name the device. Raw credentials and provider secrets are never
        -- stored here; application code redacts before insert.
        CREATE TABLE IF NOT EXISTS audit_events (
          event_id TEXT PRIMARY KEY NOT NULL,
          type TEXT NOT NULL,
          outcome TEXT NOT NULL
            CHECK (outcome IN (
              'rejected', 'denied', 'failed', 'issued', 'revoked', 'exchanged'
            )),
          at INTEGER NOT NULL,
          client_id TEXT,
          command TEXT,
          remote_address TEXT,
          details_json TEXT NOT NULL CHECK (json_valid(details_json))
        ) STRICT;

        -- Newest events across the environment, keyset-paginated by (at, event_id).
        CREATE INDEX IF NOT EXISTS audit_events_at_idx
          ON audit_events(at DESC, event_id DESC);

        -- Per-client trail, same keyset.
        CREATE INDEX IF NOT EXISTS audit_events_client_at_idx
          ON audit_events(client_id, at DESC, event_id DESC);

        -- One event type (path.rejected, token.revoked, …), same keyset.
        CREATE INDEX IF NOT EXISTS audit_events_type_at_idx
          ON audit_events(type, at DESC, event_id DESC);
      `)
    },
  },
  {
    version: 6,
    name: 'workspace_last_used',
    up(database) {
      const columns = new Set(
        (database.prepare('PRAGMA table_info(workspaces)').all() as { name: string }[]).map(
          (column) => column.name,
        ),
      )
      if (!columns.has('last_used_at')) {
        // When a session last started in the workspace (CAL-50); null until one has.
        database.exec('ALTER TABLE workspaces ADD COLUMN last_used_at INTEGER')
      }
    },
  },
  {
    version: 7,
    name: 'turn_command_id',
    up(database) {
      const columns = new Set(
        (database.prepare('PRAGMA table_info(turns)').all() as { name: string }[]).map(
          (column) => column.name,
        ),
      )
      if (!columns.has('command_id')) {
        // The client-minted id of the send that started the turn. Null on turns
        // recorded before this column, which the unique index below tolerates
        // because SQLite treats NULLs as distinct.
        database.exec('ALTER TABLE turns ADD COLUMN command_id TEXT')
      }
      // Both the retry lookup and the guarantee that one command id can only
      // ever have started one turn in a thread.
      database.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS turns_thread_command_id_idx
          ON turns(thread_id, command_id);
      `)
    },
  },
  {
    version: 8,
    name: 'session_composer_state',
    up(database) {
      const columns = new Set(
        (database.prepare('PRAGMA table_info(sessions)').all() as { name: string }[]).map(
          (column) => column.name,
        ),
      )
      if (!columns.has('composer_json')) {
        // The session's own model, mode and config selection (CAL-178),
        // projected from `session.composer.updated`. Null until the session
        // has one; such a session still reads the workspace preference.
        database.exec(
          'ALTER TABLE sessions ADD COLUMN composer_json TEXT CHECK (composer_json IS NULL OR json_valid(composer_json))',
        )
      }
    },
  },
  {
    version: 9,
    name: 'artifact_session_and_source',
    up(database) {
      const columns = new Set(
        (database.prepare('PRAGMA table_info(attachments)').all() as { name: string }[]).map(
          (column) => column.name,
        ),
      )
      if (!columns.has('session_id')) {
        database.exec(`
          ALTER TABLE attachments ADD COLUMN session_id TEXT
            REFERENCES sessions(session_id) ON DELETE CASCADE;
          UPDATE attachments SET session_id = (
            SELECT session_id FROM sessions
            WHERE session_id = json_extract(attachments.metadata_json, '$.sessionId')
              AND workspace_id = attachments.workspace_id
          );
        `)
      }
      if (!columns.has('source')) {
        database.exec(`
          ALTER TABLE attachments ADD COLUMN source TEXT NOT NULL DEFAULT 'prompt'
            CHECK (source IN ('prompt', 'generated'));
          UPDATE attachments SET source = 'generated'
            WHERE json_extract(metadata_json, '$.source') = 'generated';
        `)
      }
      database.exec(`CREATE INDEX IF NOT EXISTS attachments_session_created_idx
        ON attachments(session_id, created_at, attachment_id)`)
    },
  },
  {
    version: 10,
    name: 'provider_prompt_capabilities',
    up(database) {
      const columns = new Set(
        (database.prepare('PRAGMA table_info(provider_profiles)').all() as { name: string }[]).map(
          (column) => column.name,
        ),
      )
      if (!columns.has('prompt_capabilities_json')) {
        // What the provider's process said it accepts in a prompt at
        // `initialize` (CAL-196). Null until one has completed a handshake.
        // Per-model image support rides `available_models_json`, so no column.
        database.exec(
          'ALTER TABLE provider_profiles ADD COLUMN prompt_capabilities_json TEXT CHECK (prompt_capabilities_json IS NULL OR json_valid(prompt_capabilities_json))',
        )
      }
    },
  },
  {
    version: 11,
    name: 'turn_activity',
    up(database) {
      // A turn's reasoning blocks and tool calls, one row each, keyed by the
      // id the events carry (a reasoning block's message id, a tool call id).
      // Until now they lived only in the event log, so a history page or a
      // snapshot came back as text alone. `ordinal` is drawn from the same
      // thread-wide counter as `messages.ordinal`, so one sort across both
      // tables gives the order text, thoughts and tools happened in. It is
      // REAL so rows rebuilt for turns that already happened can sit between
      // two message ordinals without renumbering the messages (see below);
      // live rows always take the next integer.
      database.exec(`
        CREATE TABLE IF NOT EXISTS turn_activity (
          activity_id TEXT PRIMARY KEY NOT NULL,
          workspace_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('reasoning', 'tool')),
          ordinal REAL NOT NULL CHECK (ordinal >= 0),
          state_json TEXT NOT NULL CHECK (json_valid(state_json)),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          FOREIGN KEY (turn_id, thread_id, workspace_id)
            REFERENCES turns(turn_id, thread_id, workspace_id) ON DELETE CASCADE,
          UNIQUE (thread_id, ordinal)
        ) STRICT;
      `)
      backfillTurnActivity(database)
    },
  },
  {
    version: 12,
    name: 'session_settled_at',
    up(database) {
      const columns = new Set(
        (database.prepare('PRAGMA table_info(sessions)').all() as { name: string }[]).map(
          (column) => column.name,
        ),
      )
      if (!columns.has('settled_at')) {
        // When the user settled the session, projected from `session.updated`.
        // Null while the session is active; a new turn or question clears it.
        database.exec('ALTER TABLE sessions ADD COLUMN settled_at INTEGER')
      }
    },
  },
  {
    version: 13,
    name: 'session_done_at',
    up(database) {
      const columns = new Set(
        (database.prepare('PRAGMA table_info(sessions)').all() as { name: string }[]).map(
          (column) => column.name,
        ),
      )
      if (!columns.has('done_at')) {
        // When the last turn completed, until the user opens the session.
        // Existing sessions start with nothing unseen rather than all lighting up.
        database.exec('ALTER TABLE sessions ADD COLUMN done_at INTEGER')
      }
    },
  },
  {
    version: 14,
    name: 'environment_settings',
    up(database) {
      // Settings every client of this environment shares, one row per key.
      // A key with no row takes its default, so a setting added later needs
      // no migration of its own.
      database.exec(`
        CREATE TABLE IF NOT EXISTS environment_settings (
          key TEXT PRIMARY KEY NOT NULL,
          value_json TEXT NOT NULL CHECK (json_valid(value_json)),
          updated_at INTEGER NOT NULL
        ) STRICT;
      `)
    },
  },
  {
    version: 15,
    name: 'session_title_generated',
    up(database) {
      const columns = new Set(
        (database.prepare('PRAGMA table_info(sessions)').all() as { name: string }[]).map(
          (column) => column.name,
        ),
      )
      if (!columns.has('title_generated')) {
        // Set while the title is one the title model wrote; `title_source`
        // then reads 'provider'. The `generated` source cannot go into
        // `title_source` itself: widening its CHECK means rebuilding
        // `sessions`, and dropping that table inside this transaction, with
        // foreign keys on, would cascade through every session's history.
        database.exec(`
          ALTER TABLE sessions ADD COLUMN title_generated INTEGER NOT NULL DEFAULT 0
            CHECK (title_generated IN (0, 1))
        `)
      }
    },
  },
  {
    version: 16,
    name: 'session_background_tasks',
    up(database) {
      const columns = new Set(
        (database.prepare('PRAGMA table_info(sessions)').all() as { name: string }[]).map(
          (column) => column.name,
        ),
      )
      if (!columns.has('background_tasks_json')) {
        // The background tasks a session still has running, as the provider
        // last reported them; NULL when there are none. Kept on the row so the
        // projection can rest a finished turn at `running` in the same
        // transaction, and so a client that connects later sees the work.
        database.exec(`
          ALTER TABLE sessions ADD COLUMN background_tasks_json TEXT
            CHECK (background_tasks_json IS NULL OR json_valid(background_tasks_json))
        `)
      }
      const turnColumns = new Set(
        (database.prepare('PRAGMA table_info(turns)').all() as { name: string }[]).map(
          (column) => column.name,
        ),
      )
      if (!turnColumns.has('origin')) {
        // Set on a turn the provider began by itself after a background task
        // finished; NULL on every turn a user sent. A history page says so,
        // because such a turn has no user message to be introduced by.
        database.exec(`
          ALTER TABLE turns ADD COLUMN origin TEXT
            CHECK (origin IS NULL OR origin = 'background')
        `)
      }
    },
  },
  {
    version: 17,
    name: 'composer_drafts',
    up(database) {
      const columns = new Set(
        (database.prepare('PRAGMA table_info(drafts)').all() as { name: string }[]).map(
          (column) => column.name,
        ),
      )
      if (columns.has('draft_id')) return
      // The v2 table was keyed by an existing session, so it could not hold a
      // draft for a session not created yet. Nothing ever wrote to it, and no
      // table references it, so it is replaced rather than migrated.
      database.exec(`
        DROP TABLE IF EXISTS drafts;

        CREATE TABLE drafts (
          draft_id TEXT PRIMARY KEY NOT NULL,
          -- A session's own composer. The draft id is the session id, so the
          -- session has one draft whichever device writes it, and the draft
          -- goes with the session.
          session_id TEXT UNIQUE REFERENCES sessions(session_id) ON DELETE CASCADE,
          -- A new-session draft's project. Kept when the project is removed:
          -- the user picks another one rather than losing what they typed.
          workspace_id TEXT REFERENCES workspaces(workspace_id) ON DELETE SET NULL,
          -- The id a new-session draft's session gets when it is sent.
          launch_session_id TEXT,
          content_json TEXT NOT NULL CHECK (json_valid(content_json)),
          revision INTEGER NOT NULL CHECK (revision > 0),
          updated_by_client_id TEXT REFERENCES authorized_clients(client_id) ON DELETE SET NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          -- Set when the draft was sent or discarded. The row stays so a save
          -- based on an older revision is refused instead of bringing it back.
          deleted_at INTEGER,
          -- The revision of the draft's last deletion, kept after the draft is
          -- written again: a save from before it is still refused then.
          deleted_revision INTEGER NOT NULL DEFAULT 0,
          CHECK (session_id IS NULL OR draft_id = session_id),
          CHECK (session_id IS NULL OR (workspace_id IS NULL AND launch_session_id IS NULL))
        ) STRICT;

        CREATE INDEX drafts_updated_by_client_id_idx ON drafts(updated_by_client_id);
        CREATE INDEX drafts_workspace_id_idx ON drafts(workspace_id);
        CREATE INDEX drafts_deleted_at_idx ON drafts(deleted_at) WHERE deleted_at IS NOT NULL;
      `)
    },
  },
  {
    version: 18,
    name: 'pairing_links',
    up(database) {
      database.exec(`
        -- Single-use pairing links (CAL-102). The token is a lookup key kept
        -- only as its SHA-256; the grant and label live on the row. A link is
        -- used at most once: exchanging it sets consumed_at in the same
        -- statement that checks it is still unset.
        CREATE TABLE IF NOT EXISTS pairing_links (
          link_id TEXT PRIMARY KEY NOT NULL,
          token_hash BLOB NOT NULL UNIQUE,
          -- The name the paired device gets; NULL lets the device suggest one.
          label TEXT,
          scopes_json TEXT NOT NULL CHECK (json_valid(scopes_json)),
          -- A link is only as good as its creator: revoking the creator voids
          -- the links it made, and deleting it takes them along.
          created_by_client_id TEXT NOT NULL
            REFERENCES authorized_clients(client_id) ON DELETE CASCADE,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          consumed_at INTEGER,
          consumed_by_client_id TEXT REFERENCES authorized_clients(client_id) ON DELETE SET NULL,
          revoked_at INTEGER,
          CHECK (consumed_at IS NULL OR revoked_at IS NULL)
        ) STRICT;

        CREATE INDEX IF NOT EXISTS pairing_links_created_by_client_id_idx
          ON pairing_links(created_by_client_id);
        CREATE INDEX IF NOT EXISTS pairing_links_consumed_by_client_id_idx
          ON pairing_links(consumed_by_client_id);
        -- Pending links, for the list and the outstanding-link cap.
        CREATE INDEX IF NOT EXISTS pairing_links_pending_idx
          ON pairing_links(expires_at) WHERE consumed_at IS NULL AND revoked_at IS NULL;
      `)
    },
  },
  {
    version: 19,
    name: 'draft_images_outlive_projects',
    up(database) {
      const workspaceColumn = (
        database.prepare('PRAGMA table_info(attachments)').all() as {
          name: string
          notnull: number
        }[]
      ).find((column) => column.name === 'workspace_id')
      if (workspaceColumn?.notnull === 0) return
      // A draft keeps its images when its project is removed, as it keeps its
      // text, so a held image's project can go without the image. SQLite
      // cannot relax NOT NULL or change a foreign key's action in place, so
      // the table is rebuilt. Nothing references attachments, so dropping the
      // old table touches no other row; a session's images still go with the
      // session (`session_id` cascades) when a removed project takes it.
      database.exec(`
        CREATE TABLE attachments_v19 (
          attachment_id TEXT PRIMARY KEY NOT NULL,
          workspace_id TEXT REFERENCES workspaces(workspace_id) ON DELETE SET NULL,
          message_id TEXT,
          uploaded_by_client_id TEXT REFERENCES authorized_clients(client_id) ON DELETE SET NULL,
          storage_key TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
          metadata_json TEXT CHECK (metadata_json IS NULL OR json_valid(metadata_json)),
          created_at INTEGER NOT NULL,
          session_id TEXT REFERENCES sessions(session_id) ON DELETE CASCADE,
          source TEXT NOT NULL DEFAULT 'prompt' CHECK (source IN ('prompt', 'generated')),
          FOREIGN KEY (message_id, workspace_id)
            REFERENCES messages(message_id, workspace_id) ON DELETE CASCADE
        ) STRICT;

        INSERT INTO attachments_v19 (attachment_id, workspace_id, message_id,
          uploaded_by_client_id, storage_key, name, mime_type, size_bytes, metadata_json,
          created_at, session_id, source)
        SELECT attachment_id, workspace_id, message_id, uploaded_by_client_id, storage_key, name,
          mime_type, size_bytes, metadata_json, created_at, session_id, source
        FROM attachments;

        DROP TABLE attachments;
        ALTER TABLE attachments_v19 RENAME TO attachments;

        CREATE INDEX attachments_workspace_id_idx ON attachments(workspace_id);
        CREATE INDEX attachments_message_id_idx ON attachments(message_id);
        CREATE INDEX attachments_uploaded_by_client_id_idx ON attachments(uploaded_by_client_id);
        CREATE INDEX attachments_session_created_idx
          ON attachments(session_id, created_at, attachment_id);
      `)
    },
  },
  {
    version: 20,
    name: 'open_turns_index',
    up(database) {
      // What a session waits on and whether it has a turn in flight are read
      // around every status change and for each live session a listing
      // returns (db/session-activity.ts). Keyed by state as well, they reach
      // a thread's open turns without walking the finished ones before them.
      database.exec('CREATE INDEX IF NOT EXISTS turns_thread_state_idx ON turns(thread_id, state)')
    },
  },
  {
    version: 21,
    name: 'server_truth_turns_and_replay_floor',
    up(database) {
      // Additive only (docs/sync-foundations.md §4.5, §4.7.7). A failed turn
      // keeps the message its `turn.failed` carried and an interrupted one who
      // interrupted it, so a snapshot says what the live event said. Each
      // stream gets a replay floor: sequences at or below it are not replayed,
      // because they were written in an event format this server can no
      // longer state. `event_format` records the format the log is written
      // in; no row means the format before it existed (1). Boot raises the
      // floors when the format moves (db/replay-floor.ts).
      const columns = (table: string) =>
        new Set(
          (database.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
            (column) => column.name,
          ),
        )
      const turns = columns('turns')
      if (!turns.has('failure_message')) {
        database.exec('ALTER TABLE turns ADD COLUMN failure_message TEXT')
      }
      if (!turns.has('interrupted_by')) {
        database.exec(`ALTER TABLE turns ADD COLUMN interrupted_by TEXT
          CHECK (interrupted_by IN ('user', 'server_restarted'))`)
      }
      if (!columns('event_streams').has('replay_floor')) {
        database.exec(`ALTER TABLE event_streams ADD COLUMN replay_floor INTEGER NOT NULL DEFAULT 0
          CHECK (replay_floor >= 0)`)
      }
      database.exec(`
        CREATE TABLE IF NOT EXISTS event_format (
          id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
          version INTEGER NOT NULL CHECK (version >= 1),
          updated_at INTEGER NOT NULL
        ) STRICT;
      `)
    },
  },
  {
    version: 22,
    name: 'workspace_git_and_preference_revision',
    up(database) {
      // Additive only (docs/sync-foundations.md §4.4, §3.2). A workspace keeps
      // the git reading its last observation made, so its row describes it
      // without touching the filesystem and a listing or snapshot only reads.
      // A composer preference counts its own changes, so an answer and an
      // event about it can be ordered by the server's number, not the client's.
      const columns = (table: string) =>
        new Set(
          (database.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
            (column) => column.name,
          ),
        )
      if (!columns('workspaces').has('git_json')) {
        database.exec(`ALTER TABLE workspaces ADD COLUMN git_json TEXT
          CHECK (git_json IS NULL OR json_valid(git_json))`)
      }
      if (!columns('workspace_composer_preferences').has('revision')) {
        database.exec(`ALTER TABLE workspace_composer_preferences
          ADD COLUMN revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0)`)
      }
    },
  },
  {
    version: 23,
    name: 'composer_listings',
    up(database) {
      // What a provider lists leaves the session row, which goes to every
      // browser in the sidebar: a chat keeps its listing on its thread, and a
      // workspace keeps the last one each provider gave it for a new chat to
      // borrow. A workspace's listings go with it, and `workspace.removed`
      // says so (docs/sync-foundations.md §6.4). `source_session_id` is the
      // chat that wrote the row; it has no foreign key, because a deletion
      // changes this row by no event. A writer that is gone holds nothing.
      const threadColumns = database.prepare('PRAGMA table_info(threads)').all() as {
        name: string
      }[]
      if (!threadColumns.some((column) => column.name === 'listing_json')) {
        database.exec(`ALTER TABLE threads ADD COLUMN listing_json TEXT
          CHECK (listing_json IS NULL OR json_valid(listing_json))`)
      }
      database.exec(`
        CREATE TABLE IF NOT EXISTS composer_listings (
          workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
          provider_id TEXT NOT NULL,
          config_options_json TEXT
            CHECK (config_options_json IS NULL OR json_valid(config_options_json)),
          commands_json TEXT CHECK (commands_json IS NULL OR json_valid(commands_json)),
          source_session_id TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (workspace_id, provider_id)
        ) STRICT;
      `)
      const sessions = database
        .prepare(
          `SELECT session_id, workspace_id, provider_id, composer_json, updated_at
           FROM sessions WHERE composer_json IS NOT NULL ORDER BY updated_at, session_id`,
        )
        .all() as Array<{
        session_id: string
        workspace_id: string
        provider_id: string
        composer_json: string
        updated_at: number
      }>
      const writeThread = database.prepare(
        'UPDATE threads SET listing_json = ? WHERE session_id = ?',
      )
      const writeSession = database.prepare(
        'UPDATE sessions SET composer_json = ? WHERE session_id = ?',
      )
      // Oldest session first, in the order live reports are ranked (activity
      // time, a title does not move it, then id), so the newest report on a
      // pair stands and is its source. As live: an empty command list is an
      // answer, empty settings are not.
      const writeWorkspace = database.prepare(`
        INSERT INTO composer_listings (
          workspace_id, provider_id, config_options_json, commands_json, source_session_id,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_id, provider_id) DO UPDATE SET
          config_options_json = COALESCE(excluded.config_options_json, config_options_json),
          commands_json = COALESCE(excluded.commands_json, commands_json),
          source_session_id = excluded.source_session_id,
          updated_at = excluded.updated_at
      `)
      for (const session of sessions) {
        const { configOptions, availableCommands, ...selection } = JSON.parse(
          session.composer_json,
        ) as { configOptions?: unknown[]; availableCommands?: unknown[] }
        if (configOptions === undefined && availableCommands === undefined) continue
        writeThread.run(
          JSON.stringify({
            ...(configOptions ? { configOptions } : {}),
            ...(availableCommands ? { availableCommands } : {}),
          }),
          session.session_id,
        )
        writeSession.run(JSON.stringify(selection), session.session_id)
        const options = configOptions?.length ? JSON.stringify(configOptions) : null
        const commands = availableCommands ? JSON.stringify(availableCommands) : null
        if (options === null && commands === null) continue
        writeWorkspace.run(
          session.workspace_id,
          session.provider_id,
          options,
          commands,
          session.session_id,
          session.updated_at,
        )
      }
    },
  },
  {
    version: 24,
    name: 'session_pinned_at',
    up(database) {
      const columns = new Set(
        (database.prepare('PRAGMA table_info(sessions)').all() as { name: string }[]).map(
          (column) => column.name,
        ),
      )
      if (!columns.has('pinned_at')) {
        // When the user pinned the session, projected from `session.updated`.
        // Null while it is not pinned; only the user changes it.
        database.exec('ALTER TABLE sessions ADD COLUMN pinned_at INTEGER')
      }
    },
  },
  {
    version: 25,
    name: 'tool_output',
    up(database) {
      // A tool's text, apart from its row: rows go to every client in a
      // snapshot, the text only to a client that opens the tool. Calls
      // recorded before this have none: providers never sent it to the event
      // log. Append-only, and it goes with its row.
      database.exec(`
        CREATE TABLE IF NOT EXISTS tool_output (
          activity_id TEXT NOT NULL REFERENCES turn_activity(activity_id) ON DELETE CASCADE,
          seq INTEGER NOT NULL CHECK (seq >= 0),
          text TEXT NOT NULL,
          PRIMARY KEY (activity_id, seq)
        ) STRICT, WITHOUT ROWID;
      `)
    },
  },
  {
    version: 26,
    name: 'turn_notices',
    up(database) {
      // Durable notices of a turn (a compaction, a model switch, a refusal, a
      // usage warning, a provider's warning), one row each. `ordinal` comes
      // from the thread-wide counter messages and turn activity share, so one
      // sort places a notice where it happened. They go with their turn.
      database.exec(`
        CREATE TABLE IF NOT EXISTS turn_notices (
          notice_id TEXT PRIMARY KEY NOT NULL,
          workspace_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          ordinal REAL NOT NULL CHECK (ordinal >= 0),
          notice_json TEXT NOT NULL CHECK (json_valid(notice_json)),
          created_at INTEGER NOT NULL,
          FOREIGN KEY (turn_id, thread_id, workspace_id)
            REFERENCES turns(turn_id, thread_id, workspace_id) ON DELETE CASCADE,
          UNIQUE (thread_id, ordinal)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS turn_notices_turn_id_idx ON turn_notices(turn_id);
      `)
      // The rest of a failure, beside its reason and message: what can be done
      // about it, when a limit resets, and the provider's own words.
      const turns = new Set(
        (database.prepare('PRAGMA table_info(turns)').all() as { name: string }[]).map(
          (column) => column.name,
        ),
      )
      for (const column of ['failure_action', 'failure_resets_at', 'failure_detail']) {
        if (!turns.has(column)) database.exec(`ALTER TABLE turns ADD COLUMN ${column} TEXT`)
      }
    },
  },
  {
    version: 27,
    name: 'provider_limits',
    up(database) {
      // A provider's last usage-limit reading, one row each, so a restart does
      // not blank the meter until the next read (about a minute of CLI time).
      // `last_refresh_json` keeps the last attempt's outcome, failed ones too.
      database.exec(`
        CREATE TABLE IF NOT EXISTS provider_limits (
          provider_id TEXT PRIMARY KEY NOT NULL,
          reading_json TEXT CHECK (reading_json IS NULL OR json_valid(reading_json)),
          last_refresh_json TEXT CHECK (last_refresh_json IS NULL OR json_valid(last_refresh_json)),
          updated_at INTEGER NOT NULL
        ) STRICT;
      `)
    },
  },
  {
    version: 28,
    name: 'thread_queue',
    up(database) {
      // The messages a chat holds back while a turn runs, as the last
      // `thread.queue.updated` stated them: the whole queue, one row per
      // thread, so a restart keeps it and the snapshot reads it in one go.
      const threadColumns = database.prepare('PRAGMA table_info(threads)').all() as {
        name: string
      }[]
      if (!threadColumns.some((column) => column.name === 'queue_json')) {
        database.exec(`ALTER TABLE threads ADD COLUMN queue_json TEXT
          CHECK (queue_json IS NULL OR json_valid(queue_json))`)
      }
    },
  },
  {
    version: 29,
    name: 'message_search',
    up(database) {
      // What `search.messages` looks through: each finished message's text,
      // one row per message, indexed by FTS5 (`message_search` reads its text
      // from `message_text`, so it is stored once). A message is written here
      // when its turn ends (event-projection.ts) and leaves with its message;
      // the triggers keep the index in step with the rows. The integer key is
      // the index's rowid, which a VACUUM must not renumber. No stemmer: every
      // word is searched as a prefix, and a stemmed prefix misses ("pay" stems
      // to "pai", which no longer starts "payload").
      database.exec(`
        CREATE TABLE IF NOT EXISTS message_text (
          search_rowid INTEGER PRIMARY KEY,
          message_id TEXT NOT NULL UNIQUE REFERENCES messages(message_id) ON DELETE CASCADE,
          body TEXT NOT NULL
        ) STRICT;

        CREATE VIRTUAL TABLE IF NOT EXISTS message_search USING fts5(
          body,
          content = 'message_text',
          content_rowid = 'search_rowid',
          tokenize = 'unicode61 remove_diacritics 2'
        );

        CREATE TRIGGER IF NOT EXISTS message_text_ai AFTER INSERT ON message_text BEGIN
          INSERT INTO message_search (rowid, body) VALUES (new.search_rowid, new.body);
        END;
        CREATE TRIGGER IF NOT EXISTS message_text_ad AFTER DELETE ON message_text BEGIN
          INSERT INTO message_search (message_search, rowid, body)
            VALUES ('delete', old.search_rowid, old.body);
        END;
        CREATE TRIGGER IF NOT EXISTS message_text_au AFTER UPDATE ON message_text BEGIN
          INSERT INTO message_search (message_search, rowid, body)
            VALUES ('delete', old.search_rowid, old.body);
          INSERT INTO message_search (rowid, body) VALUES (new.search_rowid, new.body);
        END;
      `)
      // Every message already finished. A turn still open is indexed when it ends.
      // The same statement as `indexTurnText` in event-projection.ts, over all
      // of them; the markers a snippet is cut with (, ) are taken out.
      database.exec(`
        INSERT INTO message_text (message_id, body)
        SELECT message_id, replace(replace(body, char(2), ''), char(3), '') FROM (
          SELECT m.message_id AS message_id,
            group_concat(json_extract(p.content_json, '$.text'), char(10) ORDER BY p.ordinal) AS body
          FROM messages m JOIN message_parts p ON p.message_id = m.message_id
          WHERE m.is_final = 1 AND p.part_type = 'text'
          GROUP BY m.message_id
        )
        WHERE body IS NOT NULL AND trim(body) <> ''
        ON CONFLICT (message_id) DO NOTHING
      `)
    },
  },
  {
    version: 30,
    name: 'pull_requests',
    up(database) {
      // Pull requests linked to sessions (pull-requests/service.ts).
      //
      // `session_pull_requests` is the client-visible list: one row per link,
      // written only by the projection of `session.updated` (I1), which states
      // the session's whole list each time. `summary_json` is the summary as
      // that event stated it. `source` is host-private: how the link was made,
      // given to the write that creates the row (WriteOptions).
      //
      // `pull_requests` is the environment's own copy of GitHub, one row per
      // pull request however many sessions link it: what the poller last read,
      // the detail `pull_request.get` answers with, and what went wrong. No
      // client reads it; it is where each session's list is built from.
      // `detail_json` is everything one read returned (summary fields
      // included); `state` is kept beside it for the poller's query.
      // `synced_at` is the last read that worked, `changed_at` the last one
      // that found something new (what clients see as `syncedAt`), and
      // `attempted_at` the last try, failed or not, which paces the poller.
      database.exec(`
        CREATE TABLE IF NOT EXISTS session_pull_requests (
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          repository TEXT NOT NULL,
          number INTEGER NOT NULL,
          url TEXT NOT NULL,
          linked_at INTEGER NOT NULL,
          source TEXT NOT NULL CHECK (source IN ('tool', 'gh_pr_create')),
          summary_json TEXT NOT NULL CHECK (json_valid(summary_json)),
          PRIMARY KEY (session_id, repository, number)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS session_pull_requests_by_pull_request
          ON session_pull_requests (repository, number);

        CREATE TABLE IF NOT EXISTS pull_requests (
          repository TEXT NOT NULL,
          number INTEGER NOT NULL,
          url TEXT NOT NULL,
          state TEXT CHECK (state IS NULL OR state IN ('open', 'draft', 'merged', 'closed')),
          github_updated_at INTEGER,
          detail_json TEXT CHECK (detail_json IS NULL OR json_valid(detail_json)),
          synced_at INTEGER,
          changed_at INTEGER,
          problem TEXT CHECK (
            problem IS NULL OR problem IN ('not_signed_in', 'not_found', 'unreachable')
          ),
          attempted_at INTEGER,
          PRIMARY KEY (repository, number)
        ) STRICT;
      `)
    },
  },
  {
    version: 31,
    name: 'workspace_kind',
    up(database) {
      // Additive only. `kind` is null for every folder a user registered and
      // 'scratch' for the environment's own "No project" workspace, which
      // the registry creates under the data directory (workspaces.ts).
      const columns = database.prepare('PRAGMA table_info(workspaces)').all() as {
        name: string
      }[]
      if (!columns.some((column) => column.name === 'kind')) {
        database.exec(`ALTER TABLE workspaces ADD COLUMN kind TEXT
          CHECK (kind IS NULL OR kind = 'scratch')`)
      }
    },
  },
  {
    version: 32,
    name: 'session_cooking_at',
    up(database) {
      const columns = new Set(
        (database.prepare('PRAGMA table_info(sessions)').all() as { name: string }[]).map(
          (column) => column.name,
        ),
      )
      if (!columns.has('cooking_at')) {
        // When the user sent the session cooking, projected from `session.updated`.
        // Null while it is not; the projection clears it when the session
        // needs the user (a completed turn, a request, a failure).
        database.exec('ALTER TABLE sessions ADD COLUMN cooking_at INTEGER')
      }
    },
  },
  {
    version: 33,
    name: 'subagents',
    up(database) {
      // Subagents (docs/decisions/subagents.md).
      //
      // A child session that holds a subagent's work says so on its row:
      // `subagent_id`, `subagent_origin` and `subagent_promptable` are the
      // summary's `subagent`, written once by `session.created`. A native
      // child is filed under the session whose agent started it, so a
      // permission it raises also leaves that session waiting (its provider
      // is blocked), which `subagent_origin` lets the status reads find.
      //
      // `subagents` holds each record as the last `subagent.updated` stated
      // it, on the thread that event went to: the parent's, or for a nested
      // subagent its parent subagent's child thread. `owner_session_id` and
      // `task_id` are host-private: the session whose runtime reports the
      // subagent and the runtime's own key for it, given to the write that
      // creates the row (WriteOptions), so a restart maps a later report of
      // the same subagent back to it.
      //
      // `turns.origin` gains `delegated` and `subagents`. SQLite cannot widen
      // a CHECK in place and `turns` is referenced by every message, request
      // and activity row, so the column is replaced rather than the table.
      const sessionColumns = new Set(
        (database.prepare('PRAGMA table_info(sessions)').all() as { name: string }[]).map(
          (column) => column.name,
        ),
      )
      if (!sessionColumns.has('subagent_id')) {
        database.exec(`
          ALTER TABLE sessions ADD COLUMN subagent_id TEXT;
          ALTER TABLE sessions ADD COLUMN subagent_origin TEXT
            CHECK (subagent_origin IS NULL OR subagent_origin IN ('native', 'openmanager'));
          ALTER TABLE sessions ADD COLUMN subagent_promptable INTEGER
            CHECK (subagent_promptable IS NULL OR subagent_promptable IN (0, 1));
          CREATE UNIQUE INDEX IF NOT EXISTS sessions_subagent_id_idx
            ON sessions(subagent_id) WHERE subagent_id IS NOT NULL;
        `)
      }
      database.exec(`
        CREATE TABLE IF NOT EXISTS subagents (
          subagent_id TEXT PRIMARY KEY NOT NULL,
          thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
          owner_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK (
            status IN ('pending', 'running', 'waiting', 'completed', 'failed', 'cancelled',
              'interrupted')
          ),
          record_json TEXT NOT NULL CHECK (json_valid(record_json)),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE (owner_session_id, task_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS subagents_thread_created_idx
          ON subagents(thread_id, created_at, subagent_id);
        CREATE INDEX IF NOT EXISTS subagents_unsettled_idx
          ON subagents(status) WHERE status IN ('pending', 'running', 'waiting');
      `)
      const turnSql = (
        database
          .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'turns'")
          .get() as { sql: string } | undefined
      )?.sql
      if (turnSql && !turnSql.includes("'delegated'")) {
        database.exec(`
          ALTER TABLE turns ADD COLUMN origin_v33 TEXT
            CHECK (origin_v33 IS NULL OR origin_v33 IN ('background', 'delegated', 'subagents'));
          UPDATE turns SET origin_v33 = origin WHERE origin IS NOT NULL;
          ALTER TABLE turns DROP COLUMN origin;
          ALTER TABLE turns RENAME COLUMN origin_v33 TO origin;
        `)
      }
    },
  },
  {
    version: 34,
    name: 'subagent_ordinal',
    up(database) {
      // A runtime claims the call that starts a native subagent, so no tool
      // row stands where it happened. `ordinal` gives the subagent that place:
      // it is drawn from the thread-wide counter messages, turn activity and
      // notices share, when the record is first filed, and the snapshot's
      // `order` places the card by it. Null where nothing says.
      const columns = new Set(
        (database.prepare('PRAGMA table_info(subagents)').all() as { name: string }[]).map(
          (column) => column.name,
        ),
      )
      if (columns.has('ordinal')) return
      database.exec('ALTER TABLE subagents ADD COLUMN ordinal REAL')
      // Records filed before this: just after the last thing their turn
      // recorded before the record was, which is where its call happened.
      database.exec(`
        UPDATE subagents SET ordinal = (
          SELECT MAX(placed.ordinal) + 0.5 FROM (
            SELECT ordinal, created_at FROM messages
              WHERE thread_id = subagents.thread_id
                AND turn_id = json_extract(subagents.record_json, '$.turnId')
            UNION ALL
            SELECT ordinal, created_at FROM turn_activity
              WHERE thread_id = subagents.thread_id
                AND turn_id = json_extract(subagents.record_json, '$.turnId')
            UNION ALL
            SELECT ordinal, created_at FROM turn_notices
              WHERE thread_id = subagents.thread_id
                AND turn_id = json_extract(subagents.record_json, '$.turnId')
          ) AS placed
          WHERE placed.created_at <= subagents.created_at
        )
        WHERE json_extract(record_json, '$.toolCallId') IS NOT NULL;
      `)
    },
  },
  {
    version: 35,
    name: 'message_phase',
    up(database) {
      // An assistant message's phase, as its provider marked it (Codex:
      // narration while it works, or answer text), written once by the
      // `message.delta` that creates the row. Null for user messages, for
      // providers that mark none, and for every message before this: a
      // client then takes a turn's last run of text as its answer.
      const columns = database.prepare('PRAGMA table_info(messages)').all() as { name: string }[]
      if (columns.some((column) => column.name === 'phase')) return
      database.exec(`ALTER TABLE messages ADD COLUMN phase TEXT
        CHECK (phase IS NULL OR phase IN ('commentary', 'partial_answer', 'final_answer'))`)
    },
  },
  {
    version: 36,
    name: 'provider_turn_and_item_ids',
    up(database) {
      // The provider's own ids for a turn and for the items it produced
      // (Codex: the turn id, and each agent message, reasoning and tool
      // item id), so revert, fork, dedupe and reconciliation can map the
      // transcript back to the provider's history. Host-private: stamped
      // beside the rows (thread-service.ts `stampProviderIds`), never in an
      // event. Null wherever the provider reported none, and for every row
      // before this.
      //
      // A provider's turn id is only unique within its own thread (Codex's
      // `thread/fork` reuses the source's turn ids), so it is always read
      // with the turn's `thread_id`, whose session holds the provider's
      // thread id (`sessions.provider_session_id`): the index is unique per
      // thread, not across them. A message keeps its item id in the
      // `external_id` it always had (unique per thread); a reasoning block
      // or tool call keeps it in `turn_activity.external_id`, not unique,
      // since some providers repeat tool call ids across turns.
      const columns = (table: string) =>
        new Set(
          (database.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
            (column) => column.name,
          ),
        )
      if (!columns('turns').has('provider_turn_id'))
        database.exec('ALTER TABLE turns ADD COLUMN provider_turn_id TEXT')
      if (!columns('turn_activity').has('external_id'))
        database.exec('ALTER TABLE turn_activity ADD COLUMN external_id TEXT')
      database.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS turns_provider_turn_id_idx
          ON turns(thread_id, provider_turn_id) WHERE provider_turn_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS turn_activity_external_id_idx
          ON turn_activity(thread_id, external_id) WHERE external_id IS NOT NULL;
      `)
    },
  },
  {
    version: 37,
    name: 'provider_policy',
    up(database) {
      // What a provider's own configuration rules out before any session
      // exists (CAL-250: Codex's managed policy, as blocked access presets
      // and setting values). Null until a probe that can read it has.
      const columns = database.prepare('PRAGMA table_info(provider_profiles)').all() as {
        name: string
      }[]
      if (columns.some((column) => column.name === 'policy_json')) return
      database.exec(
        'ALTER TABLE provider_profiles ADD COLUMN policy_json TEXT CHECK (policy_json IS NULL OR json_valid(policy_json))',
      )
    },
  },
  {
    version: 38,
    name: 'operation_turns',
    up(database) {
      // `turns.origin` gains `review` and `compact` (CAL-268): a message that
      // ran a provider operation instead of a prompt. Replaced as a column,
      // as in version 33, since SQLite cannot widen a CHECK in place.
      const turnSql = (
        database
          .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'turns'")
          .get() as { sql: string } | undefined
      )?.sql
      if (!turnSql || turnSql.includes("'compact'")) return
      database.exec(`
        ALTER TABLE turns ADD COLUMN origin_v38 TEXT
          CHECK (origin_v38 IS NULL OR origin_v38 IN ('background', 'delegated', 'subagents', 'review', 'compact'));
        UPDATE turns SET origin_v38 = origin WHERE origin IS NOT NULL;
        ALTER TABLE turns DROP COLUMN origin;
        ALTER TABLE turns RENAME COLUMN origin_v38 TO origin;
      `)
    },
  },
  {
    version: 39,
    name: 'subagent_provider_task',
    up(database) {
      // The provider's own id for a subagent (Claude Code's `agentId`), as its
      // runtime reported it: a subagent continued by a later process is named
      // only by that id. Null for a subagent filed before this.
      const columns = database.prepare('PRAGMA table_info(subagents)').all() as { name: string }[]
      if (columns.some((column) => column.name === 'provider_task_id')) return
      database.exec('ALTER TABLE subagents ADD COLUMN provider_task_id TEXT')
    },
  },
]

type RetainedActivityRow = {
  thread_id: string
  sequence: number
  event_name: 'message.reasoning' | 'tool.updated'
  event_json: string
}
type BackfilledActivity = {
  activityId: string
  turnId: string
  kind: 'reasoning' | 'tool'
  createdAt: number
  state: Record<string, unknown>
}
type TextBlock = { type: 'text'; text: string }

/**
 * Rebuild `turn_activity` for turns that already happened from the reasoning
 * and tool events the log still retains. Retention keeps a window of events,
 * so a turn older than that window stays text-only; everything inside it gets
 * its thoughts and tool calls back.
 *
 * Those rows need ordinals among the turn's messages, which were numbered
 * densely before this table existed. Message ordinals are left exactly as
 * they are, so a history cursor a client holds across the upgrade stays
 * valid; the activity takes fractional ordinals in the unit gap just before
 * the turn's first assistant message, or just after its prompt when the turn
 * produced no text. Interleaving within a turn is not recoverable from rows,
 * so a backfilled turn reads as it did before: thoughts, then tools, then text.
 */
function backfillTurnActivity(database: DatabaseSync): void {
  const retained = database
    .prepare(
      `SELECT streams.thread_id, log.sequence, log.event_name, log.event_json
       FROM event_log AS log
       JOIN event_streams AS streams ON streams.scope_key = log.scope_key
       WHERE streams.scope_type = 'thread'
         AND log.event_name IN ('message.reasoning', 'tool.updated')
       ORDER BY streams.thread_id, log.sequence`,
    )
    .all() as RetainedActivityRow[]
  if (retained.length === 0) return

  const selectTurn = database.prepare(
    'SELECT workspace_id FROM turns WHERE turn_id = ? AND thread_id = ?',
  )
  const turnMessages = database.prepare(
    `SELECT role, ordinal FROM messages WHERE turn_id = ? AND thread_id = ? ORDER BY ordinal`,
  )
  const insert = database.prepare(
    `INSERT OR IGNORE INTO turn_activity (
       activity_id, workspace_id, thread_id, turn_id, kind, ordinal, state_json,
       created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )

  // Fold the retained events per thread into one entry per activity id, in
  // the order each id first appeared, the same way the projector does live.
  const byThread = new Map<string, Map<string, BackfilledActivity>>()
  for (const row of retained) {
    const event = JSON.parse(row.event_json) as {
      timestamp: string
      payload: Record<string, unknown>
    }
    const payload = event.payload
    const turnId = String(payload.turnId ?? '')
    if (!turnId) continue
    const activityId = String(
      row.event_name === 'message.reasoning' ? payload.messageId : payload.toolCallId,
    )
    if (!activityId) continue
    let thread = byThread.get(row.thread_id)
    if (!thread) {
      thread = new Map()
      byThread.set(row.thread_id, thread)
    }
    const existing = thread.get(activityId)
    const createdAt = Date.parse(event.timestamp)
    if (row.event_name === 'message.reasoning') {
      const previous = (existing?.state ?? {}) as {
        content?: Array<Record<string, unknown>>
        tokens?: number
      }
      const blocks = previous.content ?? []
      const last = blocks.at(-1) as TextBlock | undefined
      const content = payload.content as Record<string, unknown> | undefined
      const merged =
        content === undefined
          ? blocks
          : last?.type === 'text' && content.type === 'text'
            ? [...blocks.slice(0, -1), { type: 'text', text: last.text + String(content.text) }]
            : [...blocks, content]
      const tokens = payload.tokens as number | undefined
      const total = tokens === undefined ? previous.tokens : Math.max(previous.tokens ?? 0, tokens)
      thread.set(activityId, {
        activityId,
        turnId,
        kind: 'reasoning',
        createdAt: existing?.createdAt ?? createdAt,
        state: {
          messageId: activityId,
          turnId,
          phase: payload.phase,
          content: merged,
          ...(total === undefined ? {} : { tokens: total }),
        },
      })
    } else {
      const { title, kind, status } = payload as Record<string, unknown>
      thread.set(activityId, {
        activityId,
        turnId,
        kind: 'tool',
        createdAt: existing?.createdAt ?? createdAt,
        state: {
          ...(existing?.state ?? {}),
          toolCallId: activityId,
          turnId,
          ...(title === undefined ? {} : { title }),
          ...(kind === undefined ? {} : { kind }),
          ...(status === undefined ? {} : { status }),
        },
      })
    }
  }

  for (const [threadId, entries] of byThread) {
    const byTurn = new Map<string, BackfilledActivity[]>()
    for (const entry of entries.values()) {
      const turn = selectTurn.get(entry.turnId, threadId) as { workspace_id: string } | undefined
      if (!turn) continue
      const list = byTurn.get(entry.turnId) ?? []
      list.push({ ...entry, state: { ...entry.state, workspaceId: turn.workspace_id } })
      byTurn.set(entry.turnId, list)
    }
    if (byTurn.size === 0) continue
    for (const [turnId, list] of byTurn) {
      const messages = turnMessages.all(turnId, threadId) as Array<{
        role: string
        ordinal: number
      }>
      if (messages.length === 0) continue
      const firstAssistant = messages.find((message) => message.role === 'assistant')
      // The unit gap below the first assistant message, or above the last
      // message when the turn produced no text, shared evenly by the rows.
      const base = firstAssistant
        ? firstAssistant.ordinal - 1
        : messages[messages.length - 1]!.ordinal
      const step = 1 / (list.length + 1)
      list.forEach((entry, index) => {
        const { workspaceId, ...state } = entry.state as { workspaceId: string } & Record<
          string,
          unknown
        >
        insert.run(
          entry.activityId,
          workspaceId,
          threadId,
          turnId,
          entry.kind,
          base + step * (index + 1),
          JSON.stringify(state),
          entry.createdAt,
          entry.createdAt,
        )
      })
    }
  }
}
