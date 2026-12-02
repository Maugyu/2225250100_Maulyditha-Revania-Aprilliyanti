-- Skema PostgreSQL JelajahGaris (setara migrasi Alembic 0001-0005 di backend/alembic).
-- Dihasilkan dari model SQLAlchemy (backend/app/models) lalu ditambah nilai DEFAULT agar aman dipakai
-- server Netlify Functions (ADR-023). Idempoten: aman dijalankan berulang (CREATE ... IF NOT EXISTS).
-- Ubah skema? Perbarui model + migrasi Alembic DAN berkas ini (DATABASE_SCHEMA.md).

CREATE TABLE IF NOT EXISTS classes (
	id SERIAL NOT NULL,
	code VARCHAR(20) NOT NULL,
	label VARCHAR(100) NOT NULL,
	ai_student_enabled BOOLEAN NOT NULL DEFAULT false,
	created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
	PRIMARY KEY (id),
	UNIQUE (code)
);

CREATE TABLE IF NOT EXISTS modules (
	id SERIAL NOT NULL,
	slug VARCHAR(50) NOT NULL,
	title VARCHAR(150) NOT NULL,
	grade INTEGER NOT NULL,
	pisa_content_category VARCHAR(40) NOT NULL,
	description TEXT,
	content_version VARCHAR(20) NOT NULL,
	is_published BOOLEAN NOT NULL DEFAULT false,
	PRIMARY KEY (id),
	UNIQUE (slug)
);

CREATE TABLE IF NOT EXISTS assessments (
	id SERIAL NOT NULL,
	module_id INTEGER NOT NULL,
	slug VARCHAR(50) NOT NULL,
	kind VARCHAR(10) NOT NULL,
	title VARCHAR(150) NOT NULL,
	instructions TEXT NOT NULL,
	PRIMARY KEY (id),
	CONSTRAINT ck_assessment_kind CHECK (kind in ('pre','post')),
	FOREIGN KEY(module_id) REFERENCES modules (id),
	UNIQUE (slug)
);

CREATE TABLE IF NOT EXISTS glossary_terms (
	id SERIAL NOT NULL,
	module_id INTEGER NOT NULL,
	key VARCHAR(50) NOT NULL,
	term VARCHAR(80) NOT NULL,
	definition VARCHAR(300) NOT NULL,
	example VARCHAR(200),
	PRIMARY KEY (id),
	UNIQUE (module_id, key),
	FOREIGN KEY(module_id) REFERENCES modules (id)
);

CREATE TABLE IF NOT EXISTS units (
	id SERIAL NOT NULL,
	module_id INTEGER NOT NULL,
	slug VARCHAR(50) NOT NULL,
	order_index INTEGER NOT NULL,
	title VARCHAR(150) NOT NULL,
	goal VARCHAR(255) NOT NULL,
	is_optional BOOLEAN NOT NULL DEFAULT false,
	PRIMARY KEY (id),
	UNIQUE (module_id, slug),
	FOREIGN KEY(module_id) REFERENCES modules (id)
);

CREATE TABLE IF NOT EXISTS users (
	id SERIAL NOT NULL,
	username VARCHAR(30) NOT NULL,
	pin_hash VARCHAR(255) NOT NULL,
	role VARCHAR(20) NOT NULL,
	class_id INTEGER,
	is_active BOOLEAN NOT NULL DEFAULT true,
	consent_confirmed BOOLEAN NOT NULL DEFAULT false,
	created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
	last_login_at TIMESTAMP WITH TIME ZONE,
	PRIMARY KEY (id),
	CONSTRAINT ck_users_role CHECK (role in ('student','researcher')),
	UNIQUE (username),
	FOREIGN KEY(class_id) REFERENCES classes (id)
);

CREATE INDEX IF NOT EXISTS ix_users_class_id ON users (class_id);

CREATE TABLE IF NOT EXISTS activities (
	id SERIAL NOT NULL,
	unit_id INTEGER NOT NULL,
	slug VARCHAR(60) NOT NULL,
	order_index INTEGER NOT NULL,
	phase VARCHAR(20) NOT NULL,
	title VARCHAR(150) NOT NULL,
	literacy_processes JSON NOT NULL,
	indicators JSON NOT NULL,
	context_category VARCHAR(40),
	content JSON NOT NULL,
	is_required BOOLEAN NOT NULL DEFAULT true,
	PRIMARY KEY (id),
	UNIQUE (unit_id, slug),
	FOREIGN KEY(unit_id) REFERENCES units (id)
);

CREATE TABLE IF NOT EXISTS assessment_items (
	id SERIAL NOT NULL,
	assessment_id INTEGER NOT NULL,
	order_index INTEGER NOT NULL,
	item_key VARCHAR(40) NOT NULL,
	prompt JSON NOT NULL,
	answer_key JSON,
	indicators JSON NOT NULL,
	PRIMARY KEY (id),
	UNIQUE (assessment_id, item_key),
	FOREIGN KEY(assessment_id) REFERENCES assessments (id)
);

CREATE TABLE IF NOT EXISTS assessment_submissions (
	id SERIAL NOT NULL,
	user_id INTEGER NOT NULL,
	assessment_id INTEGER NOT NULL,
	status VARCHAR(20) NOT NULL DEFAULT 'in_progress',
	started_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
	submitted_at TIMESTAMP WITH TIME ZONE,
	PRIMARY KEY (id),
	UNIQUE (user_id, assessment_id),
	FOREIGN KEY(user_id) REFERENCES users (id),
	FOREIGN KEY(assessment_id) REFERENCES assessments (id)
);

CREATE TABLE IF NOT EXISTS class_assessments (
	id SERIAL NOT NULL,
	class_id INTEGER NOT NULL,
	assessment_id INTEGER NOT NULL,
	is_open BOOLEAN NOT NULL DEFAULT false,
	opened_at TIMESTAMP WITH TIME ZONE,
	closed_at TIMESTAMP WITH TIME ZONE,
	PRIMARY KEY (id),
	UNIQUE (class_id, assessment_id),
	FOREIGN KEY(class_id) REFERENCES classes (id),
	FOREIGN KEY(assessment_id) REFERENCES assessments (id)
);

CREATE TABLE IF NOT EXISTS reflections (
	id SERIAL NOT NULL,
	client_id VARCHAR(36) NOT NULL,
	user_id INTEGER NOT NULL,
	unit_id INTEGER NOT NULL,
	prompt_key VARCHAR(40) NOT NULL,
	explanation TEXT,
	transfer TEXT,
	confidence INTEGER,
	skipped BOOLEAN NOT NULL DEFAULT false,
	created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
	PRIMARY KEY (id),
	CONSTRAINT ck_ref_conf CHECK (confidence is null or (confidence between 1 and 4)),
	UNIQUE (client_id),
	FOREIGN KEY(user_id) REFERENCES users (id),
	FOREIGN KEY(unit_id) REFERENCES units (id)
);

CREATE INDEX IF NOT EXISTS ix_reflections_user_unit ON reflections (user_id, unit_id);

CREATE TABLE IF NOT EXISTS ai_chats (
	id SERIAL NOT NULL,
	user_id INTEGER NOT NULL,
	activity_id INTEGER,
	step_key VARCHAR(40),
	question TEXT NOT NULL,
	reply TEXT NOT NULL,
	status VARCHAR(20) NOT NULL DEFAULT 'ok',
	model VARCHAR(60) NOT NULL,
	created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
	PRIMARY KEY (id),
	FOREIGN KEY(user_id) REFERENCES users (id),
	FOREIGN KEY(activity_id) REFERENCES activities (id)
);

CREATE INDEX IF NOT EXISTS ix_ai_chats_user ON ai_chats (user_id);

CREATE TABLE IF NOT EXISTS attempts (
	id SERIAL NOT NULL,
	client_id VARCHAR(36) NOT NULL,
	user_id INTEGER NOT NULL,
	activity_id INTEGER NOT NULL,
	content_version VARCHAR(20) NOT NULL,
	status VARCHAR(20) NOT NULL DEFAULT 'in_progress',
	last_step_key VARCHAR(40),
	started_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
	updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
	completed_at TIMESTAMP WITH TIME ZONE,
	PRIMARY KEY (id),
	UNIQUE (client_id),
	FOREIGN KEY(user_id) REFERENCES users (id),
	FOREIGN KEY(activity_id) REFERENCES activities (id)
);

CREATE INDEX IF NOT EXISTS ix_attempts_user_activity ON attempts (user_id, activity_id);

CREATE TABLE IF NOT EXISTS item_responses (
	id SERIAL NOT NULL,
	submission_id INTEGER NOT NULL,
	item_id INTEGER NOT NULL,
	response JSON NOT NULL,
	auto_scores JSON,
	updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
	PRIMARY KEY (id),
	UNIQUE (submission_id, item_id),
	FOREIGN KEY(submission_id) REFERENCES assessment_submissions (id),
	FOREIGN KEY(item_id) REFERENCES assessment_items (id)
);

CREATE TABLE IF NOT EXISTS ai_logs (
	id SERIAL NOT NULL,
	researcher_id INTEGER NOT NULL,
	kind VARCHAR(30) NOT NULL,
	item_response_id INTEGER,
	scope VARCHAR(100),
	model VARCHAR(60) NOT NULL,
	output JSON NOT NULL,
	created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
	PRIMARY KEY (id),
	FOREIGN KEY(researcher_id) REFERENCES users (id),
	FOREIGN KEY(item_response_id) REFERENCES item_responses (id)
);

CREATE TABLE IF NOT EXISTS rubric_scores (
	id SERIAL NOT NULL,
	item_response_id INTEGER NOT NULL,
	indicator VARCHAR(5) NOT NULL,
	score INTEGER NOT NULL,
	rater_id INTEGER NOT NULL,
	note VARCHAR(500),
	scored_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
	PRIMARY KEY (id),
	UNIQUE (item_response_id, indicator, rater_id),
	CONSTRAINT ck_rubric_score CHECK (score between 0 and 3),
	FOREIGN KEY(item_response_id) REFERENCES item_responses (id),
	FOREIGN KEY(rater_id) REFERENCES users (id)
);

CREATE TABLE IF NOT EXISTS step_responses (
	id SERIAL NOT NULL,
	client_id VARCHAR(36) NOT NULL,
	attempt_id INTEGER NOT NULL,
	step_key VARCHAR(40) NOT NULL,
	step_type VARCHAR(30) NOT NULL,
	try_number INTEGER NOT NULL,
	response JSON NOT NULL,
	is_correct BOOLEAN,
	feedback_code VARCHAR(30),
	hint_level_max INTEGER NOT NULL DEFAULT 0,
	solution_revealed BOOLEAN NOT NULL DEFAULT false,
	answered_at TIMESTAMP WITH TIME ZONE NOT NULL,
	received_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
	PRIMARY KEY (id),
	UNIQUE (client_id),
	FOREIGN KEY(attempt_id) REFERENCES attempts (id)
);

CREATE INDEX IF NOT EXISTS ix_step_responses_attempt_step ON step_responses (attempt_id, step_key);

-- Pembatasan percobaan login yang bertahan di antara pemanggilan fungsi serverless (SECURITY §3).
-- Hanya dipakai server Netlify Functions; backend FastAPI memakai pembatas di memori.
CREATE TABLE IF NOT EXISTS login_failures (
	id SERIAL NOT NULL,
	username VARCHAR(30) NOT NULL,
	failed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
	PRIMARY KEY (id)
);

CREATE INDEX IF NOT EXISTS ix_login_failures_user_time ON login_failures (username, failed_at);

-- Penanda versi agar basis data yang sama tetap bisa dikelola Alembic (backend Python) bila diperlukan.
CREATE TABLE IF NOT EXISTS alembic_version (
	version_num VARCHAR(32) NOT NULL,
	CONSTRAINT alembic_version_pkc PRIMARY KEY (version_num)
);
INSERT INTO alembic_version (version_num)
SELECT '0005' WHERE NOT EXISTS (SELECT 1 FROM alembic_version);
