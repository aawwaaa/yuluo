#!/usr/bin/bash

cd client
cargo run &

echo "Running..."
cd ..

cd backend
exec npm run dev