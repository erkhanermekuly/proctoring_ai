/** Search of students in the university Active Directory (`/admin/directory`, app/directory_api.py). */

export interface DirectoryStatus {
  enabled: boolean;
}

export interface DirectoryStudent {
  login: string;
  full_name: string;
  email: string;
  /** Account in the system; null — it is created when the student is added to a group. */
  user_id: string | null;
  in_group: boolean;
  /** false — the account exists but is not an active student (a teacher cannot add it). */
  addable: boolean;
}

export interface DirectoryStudentList {
  items: DirectoryStudent[];
  /** More matches than shown: refine the query. */
  truncated: boolean;
}

export interface DirectoryStudentsResult {
  group_id: string;
  created: number;
  added: number;
  already_members: number;
  member_count: number;
}
