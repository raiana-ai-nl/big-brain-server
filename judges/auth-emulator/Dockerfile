# Firebase Auth emulator for the judges' setup: no Firebase project, account or internet sign-in needed.
# The project id starts with "demo-", which the Firebase CLI treats as an offline demo project.
FROM node:24-trixie-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends openjdk-21-jre-headless \
 && rm -rf /var/lib/apt/lists/*
RUN npm install -g firebase-tools@15.37.0
WORKDIR /emulator
COPY firebase.json ./
EXPOSE 9099
CMD ["firebase", "emulators:start", "--only", "auth", "--project", "demo-braive"]
