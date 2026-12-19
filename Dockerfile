FROM node:24-slim

WORKDIR /app

# Install all dependencies (vite, tailwindcss, and tsx are in devDependencies)
COPY package*.json ./
RUN npm ci

# Copy application source, read-only SQLite transit DBs, and Firebase config
COPY . .

# Optional public Vite build-time variables (never add server secrets as ARG)
ARG VITE_GOOGLE_MAPS_API_KEY
ARG VITE_GOOGLE_MAPS_MAP_ID
ARG VITE_MAP_ENGINE
ARG VITE_PMTILES_URL
ARG VITE_UBER_CLIENT_ID
ARG VITE_OLA_UTM_SOURCE

ENV VITE_GOOGLE_MAPS_API_KEY=$VITE_GOOGLE_MAPS_API_KEY \
    VITE_GOOGLE_MAPS_MAP_ID=$VITE_GOOGLE_MAPS_MAP_ID \
    VITE_MAP_ENGINE=$VITE_MAP_ENGINE \
    VITE_PMTILES_URL=$VITE_PMTILES_URL \
    VITE_UBER_CLIENT_ID=$VITE_UBER_CLIENT_ID \
    VITE_OLA_UTM_SOURCE=$VITE_OLA_UTM_SOURCE

# Build production PWA frontend into dist/
RUN npm run build

# Enable production runtime mode after build
ENV NODE_ENV=production

# Render injects PORT automatically (server.ts binds to 0.0.0.0:$PORT)
EXPOSE 3000

CMD ["./node_modules/.bin/tsx", "server.ts"]
