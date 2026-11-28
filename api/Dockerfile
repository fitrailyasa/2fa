FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY migrations ./migrations
COPY src ./src
RUN cargo build --release

FROM debian:bookworm-slim
RUN useradd --create-home --uid 10001 app
COPY --from=build /src/target/release/authenticator /usr/local/bin/authenticator
USER app
EXPOSE 8080
CMD ["authenticator"]
