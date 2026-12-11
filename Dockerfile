# The public SAFI panel: the live preprod wallet and "Try the attack".
# It holds no keys: trials are evaluated, never signed or submitted, and the
# chain is read through Koios, which needs no API key.
#
#   docker build -t safi-panel .
#   docker run -p 8080:8080 safi-panel      # http://localhost:8080

# 1. Compile the validators. The same Aiken version gives the same script
#    hashes, so the page finds the wallet deployed on preprod.
FROM debian:bookworm-slim AS onchain
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git \
  && rm -rf /var/lib/apt/lists/*
ARG AIKEN_VERSION=v1.1.24
RUN curl -fsSL "https://github.com/aiken-lang/aiken/releases/download/${AIKEN_VERSION}/aiken-x86_64-unknown-linux-musl.tar.gz"   | tar -xz -C /usr/local/bin --strip-components=1 aiken-x86_64-unknown-linux-musl/aiken
WORKDIR /safi/on-chain
COPY on-chain/ ./
RUN aiken build && mkdir -p ../blueprint && cp plutus.json ../blueprint/plutus.json

# 2. Serve the panel.
FROM node:22-slim
WORKDIR /safi
COPY .env ./
COPY deployments/ deployments/
COPY --from=onchain /safi/blueprint/plutus.json blueprint/plutus.json
WORKDIR /safi/off-chain
COPY off-chain/package.json off-chain/package-lock.json ./
RUN npm ci --no-audit --no-fund
# Only what the panel runs: never off-chain/keys/, .env.local, invoices or
# logs, even when they exist on the machine that builds the image.
COPY off-chain/tsconfig.json ./
COPY off-chain/scripts/ scripts/
COPY off-chain/src/ src/
COPY off-chain/panel/ panel/
RUN node scripts/bundle-blueprint.mjs
ENV PANEL_PUBLIC=1 PROVIDER=koios PORT=8080 NODE_ENV=production
EXPOSE 8080
CMD ["npx", "tsx", "src/panel.ts"]
