use thiserror::Error;

/// Domain errors produced by SpotCensor subsystems.
#[derive(Debug, Error)]
pub enum SpotCensorError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("http error: {0}")]
    Http(String),

    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("id3 tag error: {0}")]
    Id3(#[from] id3::Error),

    #[error("invalid audio payload: {0}")]
    InvalidAudio(String),
}
