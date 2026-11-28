use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;

#[derive(Debug)]
pub enum AppError {
    BadRequest(&'static str),
    Unauthorized(&'static str),
    Forbidden(&'static str),
    NotFound,
    Conflict(&'static str),
    TooMany,
    Internal,
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let (status, message) = match self {
            Self::BadRequest(message) => (StatusCode::BAD_REQUEST, message),
            Self::Unauthorized(message) => (StatusCode::UNAUTHORIZED, message),
            Self::Forbidden(message) => (StatusCode::FORBIDDEN, message),
            Self::NotFound => (StatusCode::NOT_FOUND, "Not found."),
            Self::Conflict(message) => (StatusCode::CONFLICT, message),
            Self::TooMany => (
                StatusCode::TOO_MANY_REQUESTS,
                "Too many sign-in attempts. Try again later.",
            ),
            Self::Internal => (StatusCode::INTERNAL_SERVER_ERROR, "Something went wrong."),
        };
        (status, Json(serde_json::json!({ "error": message }))).into_response()
    }
}

pub fn from_db(err: sqlx::Error) -> AppError {
    tracing::error!(error = %err, "database");
    AppError::Internal
}

pub fn is_unique(err: &sqlx::Error) -> bool {
    match err {
        sqlx::Error::Database(db) => {
            db.is_unique_violation() || db.message().contains("UNIQUE constraint failed")
        }
        _ => false,
    }
}
