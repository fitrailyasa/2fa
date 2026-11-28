#![forbid(unsafe_code)]

use authenticator::{build_app, Config};

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let config = match Config::from_env() {
        Ok(config) => config,
        Err(error) => {
            tracing::error!(error = %error, "invalid configuration");
            std::process::exit(1);
        }
    };

    let app = match build_app(config).await {
        Ok(app) => app,
        Err(error) => {
            tracing::error!(error = %error, "failed to start the application");
            std::process::exit(1);
        }
    };

    let listener = match tokio::net::TcpListener::bind("0.0.0.0:8080").await {
        Ok(listener) => listener,
        Err(error) => {
            tracing::error!(error = %error, "failed to bind 0.0.0.0:8080");
            std::process::exit(1);
        }
    };
    tracing::info!("listening on 0.0.0.0:8080");
    if let Err(error) = axum::serve(listener, app).await {
        tracing::error!(error = %error, "server stopped");
        std::process::exit(1);
    }
}
