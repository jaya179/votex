const mysql = require('mysql2/promise');
require('dotenv').config();

async function columnExists(conn, table, column) {
  const [rows] = await conn.query(
    `SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=? LIMIT 1`,
    [table, column]
  );
  return Boolean(rows.length);
}

async function addColumn(conn, table, column, definition) {
  if (!(await columnExists(conn, table, column))) {
    await conn.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`);
  }
}

async function tableExists(conn, table) {
  const [rows] = await conn.query(
    `SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? LIMIT 1`,
    [table]
  );
  return Boolean(rows.length);
}

async function ensureTable(conn, sql) {
  await conn.query(sql);
}

async function bootstrap() {
  const dbName = process.env.DB_NAME || 'voting1';
  const rootConn = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || ''
  });
  await rootConn.query(`CREATE DATABASE IF NOT EXISTS \`${dbName.replace(/`/g, '')}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  await rootConn.end();

  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: dbName
  });
  try {
    // Legacy/base tables. Existing data is preserved; only missing columns are added.
    await ensureTable(conn, `CREATE TABLE IF NOT EXISTS institutions (
      id BIGINT PRIMARY KEY AUTO_INCREMENT,
      name VARCHAR(255) NOT NULL,
      code VARCHAR(80) UNIQUE,
      address VARCHAR(500), status VARCHAR(30) DEFAULT 'Active',
      timezone VARCHAR(80) DEFAULT 'Asia/Kolkata', academic_year VARCHAR(30),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

    if (await tableExists(conn, 'institutions')) {
      await addColumn(conn, 'institutions', 'timezone', "VARCHAR(80) DEFAULT 'Asia/Kolkata'");
      await addColumn(conn, 'institutions', 'academic_year', 'VARCHAR(30)');
      await addColumn(conn, 'institutions', 'updated_at', 'TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP');
    }

    await ensureTable(conn, `CREATE TABLE IF NOT EXISTS admins (
      id BIGINT PRIMARY KEY AUTO_INCREMENT,
      institution_id BIGINT NULL,
      full_name VARCHAR(255) NOT NULL,
      username VARCHAR(120) NOT NULL,
      email VARCHAR(255),
      phone VARCHAR(40),
      department VARCHAR(160),
      password_hash VARCHAR(255) NOT NULL,
      security_pin_hash VARCHAR(255),
      account_type ENUM('PRIMARY','LEGACY') DEFAULT 'PRIMARY',
      status ENUM('Active','Disabled') DEFAULT 'Active',
      password_change_required TINYINT(1) DEFAULT 0,
      profile_photo VARCHAR(500),
      last_login DATETIME NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_admin_inst (institution_id), INDEX idx_admin_email (email)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

    for (const [name, def] of [
      ['institution_id','BIGINT NULL'], ['full_name','VARCHAR(255)'], ['username','VARCHAR(120)'], ['email','VARCHAR(255)'], ['phone','VARCHAR(40)'],
      ['security_pin_hash','VARCHAR(255)'], ['account_type',"VARCHAR(30) DEFAULT 'PRIMARY'"], ['status',"VARCHAR(30) DEFAULT 'Active'"],
      ['password_change_required','TINYINT(1) DEFAULT 0'], ['profile_photo','VARCHAR(500)'], ['last_login','DATETIME NULL'],
      ['created_at','TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP'], ['updated_at','TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP']
    ]) await addColumn(conn, 'admins', name, def);

    // Backfill common legacy names if those legacy columns exist.
    if (await columnExists(conn,'admins','name')) await conn.query(`UPDATE admins SET full_name=COALESCE(NULLIF(full_name,''),name)`);
    if (await columnExists(conn,'admins','admin_id')) await conn.query(`UPDATE admins SET username=COALESCE(NULLIF(username,''),admin_id)`);
    if (await columnExists(conn,'admins','password')) await conn.query(`UPDATE admins SET password_hash=COALESCE(NULLIF(password_hash,''),password)`);
    await conn.query(`UPDATE admins SET account_type=COALESCE(account_type,'PRIMARY'), status=COALESCE(status,'Active')`);

    await ensureTable(conn, `CREATE TABLE IF NOT EXISTS voters (
      id BIGINT PRIMARY KEY AUTO_INCREMENT,
      institution_id BIGINT NOT NULL,
      full_name VARCHAR(255) NOT NULL,
      voter_id VARCHAR(120), roll_number VARCHAR(120), student_id VARCHAR(120), admission_number VARCHAR(120),
      faculty_id VARCHAR(120), employee_id VARCHAR(120), participant_type VARCHAR(80),
      department VARCHAR(255), email VARCHAR(255), mobile VARCHAR(40), password_hash VARCHAR(255) NOT NULL,
      profile_photo VARCHAR(500), status VARCHAR(40) DEFAULT 'Eligible',
      student_status VARCHAR(40) DEFAULT 'Studying', eligibility_status VARCHAR(40) DEFAULT 'Eligible',
      suspension_reason VARCHAR(500), suspension_start DATE NULL, suspension_end DATE NULL,
      password_change_required TINYINT(1) DEFAULT 1, login_identifier_type VARCHAR(40) DEFAULT 'Roll Number',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_voter_inst (institution_id), INDEX idx_voter_roll (roll_number), INDEX idx_voter_vid (voter_id), INDEX idx_voter_dept (department)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    for (const [name, def] of [
      ['institution_id','BIGINT NOT NULL'],['full_name','VARCHAR(255)'],['voter_id','VARCHAR(120)'],['roll_number','VARCHAR(120)'],['student_id','VARCHAR(120)'],['admission_number','VARCHAR(120)'],
      ['faculty_id','VARCHAR(120)'],['employee_id','VARCHAR(120)'],['participant_type','VARCHAR(80)'],['department','VARCHAR(255)'],['email','VARCHAR(255)'],['mobile','VARCHAR(40)'],['password_hash','VARCHAR(255)'],['profile_photo','VARCHAR(500)'],
      ['student_status',"VARCHAR(40) DEFAULT 'Studying'"],['eligibility_status',"VARCHAR(40) DEFAULT 'Eligible'"],['suspension_reason','VARCHAR(500)'],['suspension_start','DATE NULL'],['suspension_end','DATE NULL'],
      ['password_change_required','TINYINT(1) DEFAULT 1'],['login_identifier_type',"VARCHAR(40) DEFAULT 'Roll Number'"],['updated_at','TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP']
    ]) await addColumn(conn,'voters',name,def);
    await conn.query(`UPDATE voters SET student_status=CASE WHEN status='Suspended' THEN 'Suspended' WHEN status IN ('Not Eligible','Inactive') THEN 'Studying' ELSE 'Studying' END WHERE student_status IS NULL OR student_status=''`);
    await conn.query(`UPDATE voters SET eligibility_status=CASE WHEN status='Eligible' THEN 'Eligible' WHEN status='Suspended' THEN 'Not Eligible' ELSE 'Not Eligible' END WHERE eligibility_status IS NULL OR eligibility_status=''`);

    await ensureTable(conn, `CREATE TABLE IF NOT EXISTS elections (
      id BIGINT PRIMARY KEY AUTO_INCREMENT,
      institution_id BIGINT NOT NULL,
      name VARCHAR(255) NOT NULL,
      type VARCHAR(80) DEFAULT 'Student Election',
      description TEXT,
      status VARCHAR(30) DEFAULT 'Draft',
      start_time DATETIME NULL, end_time DATETIME NULL,
      access_token VARCHAR(80) UNIQUE,
      cover_image VARCHAR(500), academic_year VARCHAR(30),
      voting_model VARCHAR(20) DEFAULT 'CANDIDATE', selection_rule VARCHAR(20) DEFAULT 'ONE',
      result_published TINYINT(1) DEFAULT 0,
      eligibility_mode VARCHAR(40) DEFAULT 'all', eligibility_department VARCHAR(255), eligibility_year VARCHAR(80),
      allow_skip TINYINT(1) DEFAULT 0, allow_resume TINYINT(1) DEFAULT 1, show_countdown TINYINT(1) DEFAULT 1, auto_close TINYINT(1) DEFAULT 1,
      created_by BIGINT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_election_inst (institution_id), INDEX idx_election_status (status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    for (const [name, def] of [
      ['institution_id','BIGINT NOT NULL'],['type',"VARCHAR(80) DEFAULT 'Student Election'"],['cover_image','VARCHAR(500)'],['academic_year','VARCHAR(30)'],['voting_model',"VARCHAR(20) DEFAULT 'CANDIDATE'"],['selection_rule',"VARCHAR(20) DEFAULT 'ONE'"],
      ['result_published','TINYINT(1) DEFAULT 0'],['eligibility_mode',"VARCHAR(40) DEFAULT 'all'"],['eligibility_department','VARCHAR(255)'],['eligibility_year','VARCHAR(80)'],['allow_skip','TINYINT(1) DEFAULT 0'],['allow_resume','TINYINT(1) DEFAULT 1'],['show_countdown','TINYINT(1) DEFAULT 1'],['auto_close','TINYINT(1) DEFAULT 1'],['eligible_voter_ids_json','JSON NULL'],['created_by','BIGINT NULL'],['updated_at','TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP']
    ]) await addColumn(conn,'elections',name,def);

    await ensureTable(conn, `CREATE TABLE IF NOT EXISTS positions (
      id BIGINT PRIMARY KEY AUTO_INCREMENT, election_id BIGINT NOT NULL,
      name VARCHAR(180) NOT NULL, description TEXT, display_order INT DEFAULT 0,
      winner_limit INT DEFAULT 1, eligible_participant_type VARCHAR(80), selection_rule VARCHAR(20) DEFAULT 'ONE', selection_limit INT DEFAULT 1, required TINYINT(1) DEFAULT 1,
      INDEX idx_pos_election(election_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    for (const [name, def] of [['selection_rule',"VARCHAR(20) DEFAULT 'ONE'"],['selection_limit','INT DEFAULT 1'],['required','TINYINT(1) DEFAULT 1']]) await addColumn(conn,'positions',name,def);

    await ensureTable(conn, `CREATE TABLE IF NOT EXISTS candidates (
      id BIGINT PRIMARY KEY AUTO_INCREMENT, institution_id BIGINT NULL, election_id BIGINT NOT NULL, position_id BIGINT NOT NULL,
      candidate_id VARCHAR(120), full_name VARCHAR(255) NOT NULL, department VARCHAR(255), course VARCHAR(255), year VARCHAR(40),
      party_group VARCHAR(255), slogan VARCHAR(500), manifesto TEXT, short_bio TEXT, profile_photo VARCHAR(500),
      approval_status VARCHAR(40) DEFAULT 'Approved', eligibility_status VARCHAR(40) DEFAULT 'Eligible',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_cand_election(election_id), INDEX idx_cand_position(position_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    for (const [name, def] of [['institution_id','BIGINT NULL'],['candidate_id','VARCHAR(120)'],['course','VARCHAR(255)'],['year','VARCHAR(40)'],['short_bio','TEXT'],['updated_at','TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP']]) await addColumn(conn,'candidates',name,def);

    // Preserve the existing unique vote constraint. If the old votes table exists, add missing columns only.
    await ensureTable(conn, `CREATE TABLE IF NOT EXISTS votes (
      id BIGINT PRIMARY KEY AUTO_INCREMENT,
      election_id BIGINT NOT NULL,
      voter_id BIGINT NOT NULL,
      position_id BIGINT NOT NULL,
      candidate_id BIGINT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_vote_once_per_position (election_id,voter_id,position_id),
      INDEX idx_votes_election(election_id), INDEX idx_votes_candidate(candidate_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    for (const [name, def] of [['election_id','BIGINT NOT NULL'],['voter_id','BIGINT NOT NULL'],['position_id','BIGINT NOT NULL'],['candidate_id','BIGINT NOT NULL']]) await addColumn(conn,'votes',name,def);

    await ensureTable(conn, `CREATE TABLE IF NOT EXISTS vote_selections (
      id BIGINT PRIMARY KEY AUTO_INCREMENT, election_id BIGINT NOT NULL, voter_id BIGINT NOT NULL, position_id BIGINT NOT NULL, candidate_id BIGINT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_vote_selection (election_id,voter_id,position_id,candidate_id), INDEX idx_vs_candidate(candidate_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

    await ensureTable(conn, `CREATE TABLE IF NOT EXISTS poll_questions (
      id BIGINT PRIMARY KEY AUTO_INCREMENT, election_id BIGINT NOT NULL, question_text TEXT NOT NULL, description TEXT,
      display_order INT DEFAULT 0, required TINYINT(1) DEFAULT 1, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, INDEX idx_pq_election(election_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await ensureTable(conn, `CREATE TABLE IF NOT EXISTS poll_options (
      id BIGINT PRIMARY KEY AUTO_INCREMENT, question_id BIGINT NOT NULL, option_text VARCHAR(500) NOT NULL, display_order INT DEFAULT 0,
      INDEX idx_po_question(question_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await ensureTable(conn, `CREATE TABLE IF NOT EXISTS poll_votes (
      id BIGINT PRIMARY KEY AUTO_INCREMENT, election_id BIGINT NOT NULL, question_id BIGINT NOT NULL, option_id BIGINT NOT NULL, voter_id BIGINT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, UNIQUE KEY uq_poll_vote(election_id,question_id,voter_id,option_id), INDEX idx_pv_voter(voter_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

    await ensureTable(conn, `CREATE TABLE IF NOT EXISTS eligible_voters (
      id BIGINT PRIMARY KEY AUTO_INCREMENT, election_id BIGINT NOT NULL, voter_id BIGINT NOT NULL,
      eligibility_status VARCHAR(40) DEFAULT 'Eligible', reason VARCHAR(500),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_eligible(election_id,voter_id), INDEX idx_ev_voter(voter_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

    await ensureTable(conn, `CREATE TABLE IF NOT EXISTS admin_sessions (
      id BIGINT PRIMARY KEY AUTO_INCREMENT, admin_id BIGINT NOT NULL, session_id VARCHAR(255) NOT NULL, expires_at DATETIME NOT NULL, invalidated_at DATETIME NULL,
      UNIQUE KEY uq_admin_session(session_id), INDEX idx_as_admin(admin_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await ensureTable(conn, `CREATE TABLE IF NOT EXISTS staff_accounts (
      id BIGINT PRIMARY KEY AUTO_INCREMENT, institution_id BIGINT NOT NULL, full_name VARCHAR(255) NOT NULL, username VARCHAR(120) NOT NULL,
      email VARCHAR(255) NOT NULL, phone VARCHAR(40), password_hash VARCHAR(255) NOT NULL, password_change_required TINYINT(1) DEFAULT 1,
      profile_photo VARCHAR(500), status ENUM('Active','Disabled') DEFAULT 'Active', created_by BIGINT NOT NULL, last_login DATETIME NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_staff_inst_username(institution_id,username), INDEX idx_staff_inst(institution_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await ensureTable(conn, `CREATE TABLE IF NOT EXISTS staff_permissions (
      id BIGINT PRIMARY KEY AUTO_INCREMENT, staff_id BIGINT NOT NULL, module_name VARCHAR(120) NOT NULL, permission_level ENUM('NONE','VIEW','MANAGE') DEFAULT 'NONE',
      UNIQUE KEY uq_staff_module(staff_id,module_name)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await ensureTable(conn, `CREATE TABLE IF NOT EXISTS staff_sessions (
      id BIGINT PRIMARY KEY AUTO_INCREMENT, staff_id BIGINT NOT NULL, session_id VARCHAR(255) NOT NULL, expires_at DATETIME NOT NULL,
      UNIQUE KEY uq_staff_session(session_id), INDEX idx_ss_staff(staff_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

    await ensureTable(conn, `CREATE TABLE IF NOT EXISTS notifications (
      id BIGINT PRIMARY KEY AUTO_INCREMENT, institution_id BIGINT NULL, user_type VARCHAR(30) NOT NULL, user_id BIGINT NOT NULL,
      title VARCHAR(255) NOT NULL, message TEXT NOT NULL, category VARCHAR(80), related_entity_type VARCHAR(80), related_entity_id BIGINT NULL,
      campaign_id BIGINT NULL, channels JSON NULL, scheduled_for DATETIME NULL, delivered_at DATETIME NULL, read_at DATETIME NULL, delivery_status VARCHAR(30) DEFAULT 'Queued', created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_notification_user(user_type,user_id), INDEX idx_notification_inst(institution_id), INDEX idx_notification_campaign(campaign_id), INDEX idx_notification_status(delivery_status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    for (const [name, def] of [['campaign_id','BIGINT NULL'],['delivered_at','DATETIME NULL'],['delivery_status',"VARCHAR(30) DEFAULT 'Queued'"]]) await addColumn(conn,'notifications',name,def);
    await ensureTable(conn, `CREATE TABLE IF NOT EXISTS notification_campaigns (
      id BIGINT PRIMARY KEY AUTO_INCREMENT, institution_id BIGINT NOT NULL, created_by_type VARCHAR(40), created_by BIGINT, title VARCHAR(255) NOT NULL, message TEXT NOT NULL,
      audience VARCHAR(80), channels JSON NULL, scheduled_for DATETIME NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, INDEX idx_nc_inst(institution_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await ensureTable(conn, `CREATE TABLE IF NOT EXISTS support_tickets (
      id BIGINT PRIMARY KEY AUTO_INCREMENT, institution_id BIGINT NOT NULL, voter_id BIGINT NULL, election_id BIGINT NULL, assigned_staff_id BIGINT NULL,
      issue_type VARCHAR(120) NOT NULL, message TEXT NOT NULL, status ENUM('Open','In Progress','Waiting for Voter','Resolved','Closed') DEFAULT 'Open',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_support_inst(institution_id), INDEX idx_support_staff(assigned_staff_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await ensureTable(conn, `CREATE TABLE IF NOT EXISTS support_messages (
      id BIGINT PRIMARY KEY AUTO_INCREMENT, ticket_id BIGINT NOT NULL, sender_type VARCHAR(40) NOT NULL, sender_id BIGINT NOT NULL,
      message TEXT NOT NULL, is_internal TINYINT(1) DEFAULT 0, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, INDEX idx_sm_ticket(ticket_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

    await ensureTable(conn, `CREATE TABLE IF NOT EXISTS push_subscriptions (
      id BIGINT PRIMARY KEY AUTO_INCREMENT, institution_id BIGINT NULL, user_type VARCHAR(30) NOT NULL, user_id BIGINT NOT NULL,
      endpoint TEXT NOT NULL, p256dh TEXT, auth_key TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_push_endpoint(endpoint(255)), INDEX idx_push_user(user_type,user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

    await ensureTable(conn, `CREATE TABLE IF NOT EXISTS audit_logs (
      id BIGINT PRIMARY KEY AUTO_INCREMENT, actor_type VARCHAR(40) NOT NULL, actor_id BIGINT NOT NULL, action VARCHAR(120) NOT NULL,
      entity_type VARCHAR(80), entity_id BIGINT NULL, field_name VARCHAR(120), old_value TEXT, new_value TEXT, details JSON NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, INDEX idx_audit_created(created_at), INDEX idx_audit_actor(actor_type,actor_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    // Keep legacy columns if present; add new ones needed by the new application.
    for (const [name, def] of [['actor_type',"VARCHAR(40) DEFAULT 'SYSTEM'"],['actor_id','BIGINT DEFAULT 0'],['action','VARCHAR(120) DEFAULT \'UNKNOWN\''],['entity_type','VARCHAR(80)'],['entity_id','BIGINT NULL'],['details','JSON NULL'],['created_at','TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP']]) await addColumn(conn,'audit_logs',name,def);

    await ensureTable(conn, `CREATE TABLE IF NOT EXISTS file_records (
      id BIGINT PRIMARY KEY AUTO_INCREMENT, institution_id BIGINT NULL, owner_type VARCHAR(40), owner_id BIGINT NULL,
      original_name VARCHAR(255), stored_path VARCHAR(500), mime_type VARCHAR(120), size_bytes BIGINT, category VARCHAR(80),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, INDEX idx_file_owner(owner_type,owner_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

    // Normalize legacy statuses where possible without deleting anything.
    if (await columnExists(conn,'elections','status')) {
      await conn.query(`UPDATE elections SET status='Ended' WHERE LOWER(status)='completed'`);
    }
    await conn.query(`UPDATE institutions SET status=COALESCE(status,'Active')`);
  } finally {
    await conn.end();
  }
}

module.exports = { bootstrap };
