# ---- web client build
FROM node:20-bookworm-slim AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json* ./
RUN npm ci || npm install
COPY web/ ./
RUN npm run build

# ---- navmesh tool deps
FROM node:20-bookworm-slim AS navmesh
WORKDIR /src/tools/navmesh
COPY tools/navmesh/package.json tools/navmesh/package-lock.json* ./
RUN npm ci || npm install
COPY tools/navmesh/ ./

# ---- glTF compression tool (Draco / Meshopt encode + decode, glTF-Transform)
FROM node:20-bookworm-slim AS gltf
WORKDIR /src/tools/gltf
COPY tools/gltf/package.json tools/gltf/package-lock.json* ./
RUN npm ci || npm install
COPY tools/gltf/gltf.mjs ./

# ---- Gaussian splat trainer (optional): OpenSplat v1.2.2 on libtorch 2.2.1.
# WITH_SPLAT=true builds it; SPLAT_RUNTIME=cpu (any PC, slow) or cuda (NVIDIA GPU, see docker-compose.gpu.yml).
# Built on Debian bookworm like the runtime image, so the OpenCV libraries match.
FROM debian:bookworm-slim AS splat
ARG WITH_SPLAT=false
ARG SPLAT_RUNTIME=cpu
ARG CUDA_ARCHS="75;80;86;89"
# libtorch compile jobs take 1-2 GB each: more in parallel can exhaust Docker's memory on a 16 GB PC.
ARG SPLAT_BUILD_JOBS=2
RUN mkdir -p /opt/opensplat && if [ "$WITH_SPLAT" = "true" ]; then set -e; \
        apt-get update && apt-get install -y --no-install-recommends build-essential cmake git ninja-build libopencv-dev wget unzip ca-certificates; \
        if [ "$SPLAT_RUNTIME" = "cuda" ]; then \
            wget -q https://developer.download.nvidia.com/compute/cuda/repos/debian12/x86_64/cuda-keyring_1.1-1_all.deb; \
            dpkg -i cuda-keyring_1.1-1_all.deb && apt-get update; \
            apt-get install -y --no-install-recommends cuda-nvcc-12-2 cuda-cudart-dev-12-2 cuda-nvrtc-dev-12-2 cuda-nvtx-12-2 \
                libcublas-dev-12-2 libcusparse-dev-12-2 libcusolver-dev-12-2 libcurand-dev-12-2 libcufft-dev-12-2; \
            export PATH=/usr/local/cuda/bin:$PATH CUDACXX=/usr/local/cuda/bin/nvcc; TORCH=cu121; RUNTIME=CUDA; \
        else TORCH=cpu; RUNTIME=CPU; fi; \
        wget -q -O /tmp/libtorch.zip "https://download.pytorch.org/libtorch/${TORCH}/libtorch-cxx11-abi-shared-with-deps-2.2.1%2B${TORCH}.zip"; \
        unzip -q /tmp/libtorch.zip -d /opt && rm /tmp/libtorch.zip; \
        git clone --depth 1 --branch v1.2.2 https://github.com/pierotofy/OpenSplat /src/opensplat; \
        cmake -S /src/opensplat -B /src/opensplat/build -GNinja -DCMAKE_BUILD_TYPE=Release -DCMAKE_PREFIX_PATH=/opt/libtorch \
            -DGPU_RUNTIME=$RUNTIME -DCMAKE_CUDA_ARCHITECTURES="$CUDA_ARCHS"; \
        ninja -C /src/opensplat/build -j "$SPLAT_BUILD_JOBS" opensplat; \
        cp /src/opensplat/build/opensplat /opt/opensplat/ && cp -a /opt/libtorch/lib /opt/opensplat/lib; \
    fi

# ---- runtime
FROM python:3.11-slim-bookworm
ARG WITH_COLMAP=false
ARG WITH_SPLAT=false
RUN apt-get update && apt-get install -y --no-install-recommends \
        libgl1 libgomp1 libglib2.0-0 openssl ffmpeg nodejs \
    && if [ "$WITH_COLMAP" = "true" ]; then apt-get install -y --no-install-recommends colmap; fi \
    && if [ "$WITH_SPLAT" = "true" ]; then apt-get install -y --no-install-recommends \
        libopencv-core406 libopencv-imgproc406 libopencv-imgcodecs406 libopencv-highgui406; fi \
    && rm -rf /var/lib/apt/lists/*
# Empty unless WITH_SPLAT=true; the server reports "trainer not installed" when the binary is missing.
COPY --from=splat /opt/opensplat /opt/opensplat

WORKDIR /app
COPY server/requirements.txt server/requirements.txt
RUN pip install --no-cache-dir -r server/requirements.txt

COPY server/ server/
COPY --from=navmesh /src/tools/navmesh tools/navmesh
COPY --from=gltf /src/tools/gltf tools/gltf
# Object detection weights (YOLOv4-tiny, Darknet, public domain) for scan processing.
COPY tools/models tools/models
COPY --from=web /src/web/dist web/dist
COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

ENV CLOVEAR_DATA_DIR=/data PYTHONUNBUFFERED=1
VOLUME /data
EXPOSE 8443
WORKDIR /app/server
ENTRYPOINT ["/entrypoint.sh"]
