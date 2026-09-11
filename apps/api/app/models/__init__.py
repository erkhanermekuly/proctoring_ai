"""Модель данных платформы (ТЗ §20). Все timestamps — UTC."""

from .admin import (
    AIModel,
    AIModelVersion,
    AIProfile,
    AuditLog,
    ConsentRecord,
    IntegrationConnection,
    LocalizationString,
    Notification,
    ProctoringPolicy,
    RetentionRule,
    SyncJob,
    SystemSetting,
)
from .auth import (
    Department,
    Group,
    GroupMember,
    Organization,
    Permission,
    RefreshToken,
    Role,
    RolePermission,
    User,
    UserRole,
)
from .exam import (
    AUTO_GRADED_TYPES,
    AnswerOption,
    AnswerRevision,
    Course,
    Exam,
    ExamAssignment,
    ExamSection,
    ExamSectionQuestion,
    ExamSession,
    GradingStatus,
    IdentityCheck,
    IdentityStatus,
    OfflinePolicy,
    Question,
    QuestionBank,
    QuestionType,
    ResultsVisibility,
    StudentAnswer,
)
from .proctoring import (
    Appeal,
    Incident,
    IncidentEvent,
    IncidentReview,
    MediaFile,
    ProctoringEvent,
    RiskSnapshot,
    SessionMessage,
    SessionRisk,
)

__all__ = [
    "AIModel", "AIModelVersion", "AIProfile", "AuditLog", "ConsentRecord", "IntegrationConnection", "LocalizationString",
    "Notification", "ProctoringPolicy", "RetentionRule", "SyncJob", "SystemSetting",
    "Department", "Group", "GroupMember", "Organization", "Permission", "RefreshToken", "Role", "RolePermission", "User", "UserRole",
    "AUTO_GRADED_TYPES", "AnswerOption", "AnswerRevision", "Course", "Exam", "ExamAssignment", "ExamSection", "ExamSectionQuestion",
    "ExamSession", "GradingStatus", "IdentityCheck", "IdentityStatus", "OfflinePolicy", "Question", "QuestionBank", "QuestionType",
    "ResultsVisibility", "StudentAnswer",
    "Appeal", "Incident", "IncidentEvent", "IncidentReview", "MediaFile", "ProctoringEvent", "RiskSnapshot", "SessionMessage", "SessionRisk",
]
