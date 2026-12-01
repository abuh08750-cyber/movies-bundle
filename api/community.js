
const crypto = require("crypto");

const SUPABASE_URL =
  "https://quczwzxnexlgehhrlmof.supabase.co";

const SUPABASE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY;

const ALLOWED_ORIGINS = [
  "https://cineflix-mocha.vercel.app"
];

function send(res, status, data) {
  return res.status(status).json(data);
}

function hashRecoveryCode(code) {
  return crypto
    .createHash("sha256")
    .update(code)
    .digest("hex");
}
function isValidUUID(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    String(value || "")
  );
}

function isValidRecoveryCode(code) {
  return /^[a-f0-9]{64}$/i.test(
    String(code || "")
  );
}

async function supabaseRequest(path, method = "GET", body = null) {
  const response = await fetch(
    `${SUPABASE_URL}/rest/v1/${path}`,
    {
      method,
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "return=representation"
      },
      ...(body ? {
        body: JSON.stringify(body)
      } : {})
    }
  );

  const data = await response.json();

  if (!response.ok) {
    throw new Error("Database request failed");
  }

  return data;
      }
function getBearerToken(req) {
  const header = req.headers.authorization || "";
  const match = header.match(/^Bearer ([a-f0-9]{64})$/i);
  return match ? match[1] : null;
}

async function createSession(userId) {
  const token = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashRecoveryCode(token);

  const expiresAt = new Date(
    Date.now() + 30 * 24 * 60 * 60 * 1000
  ).toISOString();

  await supabaseRequest(
    "cineflix_user_sessions",
    "POST",
    {
      user_id: userId,
      token_hash: tokenHash,
      expires_at: expiresAt
    }
  );

  return token;
}

async function verifySession(req) {
  const token = getBearerToken(req);

  if (!token) return null;

  const tokenHash = hashRecoveryCode(token);

  const sessions = await supabaseRequest(
    "cineflix_user_sessions?select=user_id&token_hash=eq." +
    tokenHash +
    "&expires_at=gt." +
    encodeURIComponent(new Date().toISOString()) +
    "&limit=1"
  );

  return sessions.length ? sessions[0].user_id : null;
}

async function isPublishedMovie(movieId) {
  const rows = await supabaseRequest(
    "movies?select=id&id=eq." +
    movieId +
    "&status=eq.published&limit=1"
  );

  return rows.length > 0;
}

module.exports = async function (req, res) {
  const origin = req.headers.origin;

  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization"
  );

  if (origin !== ALLOWED_ORIGINS[0]) {
    return send(res, 403, { error: "Origin not allowed" });
  }

  res.setHeader("Access-Control-Allow-Origin", origin);

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  if (req.method !== "POST") {
    return send(res, 405, { error: "Method not allowed" });
  }

  if (!SUPABASE_KEY) {
    return send(res, 500, { error: "Server configuration error" });
  }

  try {
    const body = req.body || {};
    const action = body.action;

    // CREATE PROFILE + RECOVERY CODE
    if (action === "create_profile") {
      const recoveryCode = crypto
        .randomBytes(32)
        .toString("hex");

      const recoveryHash = hashRecoveryCode(recoveryCode);

      const profiles = await supabaseRequest(
        "cineflix_user_profiles",
        "POST",
        { recovery_code_hash: recoveryHash }
      );

      const userId = profiles[0].id;
      const sessionToken = await createSession(userId);

      return send(res, 200, {
        success: true,
        recovery_code: recoveryCode,
        session_token: sessionToken
      });
    }

    // RESTORE ACCOUNT USING RECOVERY CODE
    if (action === "restore") {
      const code = String(body.recovery_code || "")
        .trim()
        .toLowerCase();

      if (!isValidRecoveryCode(code)) {
        return send(res, 400, {
          error: "Invalid recovery code"
        });
      }

      const recoveryHash = hashRecoveryCode(code);

      const profiles = await supabaseRequest(
        "cineflix_user_profiles?select=id&recovery_code_hash=eq." +
        recoveryHash +
        "&limit=1"
      );

      if (!profiles.length) {
        return send(res, 401, {
          error: "Recovery code not found"
        });
      }

      const sessionToken = await createSession(profiles[0].id);

      return send(res, 200, {
        success: true,
        session_token: sessionToken
      });
    }

    // PUBLIC APPROVED REVIEWS
    if (action === "review_list") {
      const movieId = String(body.movie_id || "");

      if (!isValidUUID(movieId)) {
        return send(res, 400, { error: "Invalid movie ID" });
      }

      const reviews = await supabaseRequest(
        "cineflix_user_reviews?select=display_name,rating,review_text,created_at&movie_id=eq." +
        movieId +
        "&status=in.(approved,pending)&order=created_at.desc&limit=100"
      );

      return send(res, 200, {
        success: true,
        reviews
      });
    }

    // ALL OTHER ACTIONS REQUIRE A SESSION
    const userId = await verifySession(req);

    if (!userId) {
      return send(res, 401, {
        error: "Session expired. Restore using your recovery code."
      });
    }

    // ADD TO WATCHLIST
    if (action === "watchlist_add") {
      const movieId = String(body.movie_id || "");

      if (!isValidUUID(movieId)) {
        return send(res, 400, { error: "Invalid movie ID" });
      }

      if (!(await isPublishedMovie(movieId))) {
        return send(res, 404, { error: "Movie not found" });
      }

      const existing = await supabaseRequest(
        "cineflix_watchlist?select=id&user_id=eq." +
        userId +
        "&movie_id=eq." +
        movieId +
        "&limit=1"
      );

      if (!existing.length) {
        await supabaseRequest(
          "cineflix_watchlist",
          "POST",
          {
            user_id: userId,
            movie_id: movieId
          }
        );
      }

      return send(res, 200, { success: true });
    }

    // GET WATCHLIST
    if (action === "watchlist_list") {
      const items = await supabaseRequest(
        "cineflix_watchlist?select=id,movie_id,created_at&user_id=eq." +
        userId +
        "&order=created_at.desc"
      );

      return send(res, 200, {
        success: true,
        watchlist: items
      });
    }

    // REMOVE FROM WATCHLIST
    if (action === "watchlist_remove") {
      const movieId = String(body.movie_id || "");

      if (!isValidUUID(movieId)) {
        return send(res, 400, { error: "Invalid movie ID" });
      }

      await supabaseRequest(
        "cineflix_watchlist?user_id=eq." +
        userId +
        "&movie_id=eq." +
        movieId,
        "DELETE"
      );

      return send(res, 200, { success: true });
    }

    // SUBMIT OR UPDATE REVIEW
    if (action === "review_submit") {
      const movieId = String(body.movie_id || "");
      const displayName = String(body.display_name || "").trim();
      const reviewText = String(body.review_text || "").trim();
      const rating = Number(body.rating);

      if (!isValidUUID(movieId)) {
        return send(res, 400, { error: "Invalid movie ID" });
      }

      if (!(await isPublishedMovie(movieId))) {
        return send(res, 404, { error: "Movie not found" });
      }

      if (
        displayName.length < 2 ||
        displayName.length > 40
      ) {
        return send(res, 400, {
          error: "Name must be 2 to 40 characters"
        });
      }

      if (
        !Number.isFinite(rating) ||
        rating < 1 ||
        rating > 10
      ) {
        return send(res, 400, {
          error: "Rating must be between 1 and 10"
        });
      }

      if (reviewText.length > 1000) {
        return send(res, 400, {
          error: "Review is too long"
        });
      }

      const existing = await supabaseRequest(
        "cineflix_user_reviews?select=id&user_id=eq." +
        userId +
        "&movie_id=eq." +
        movieId +
        "&limit=1"
      );

      const review = {
        user_id: userId,
        movie_id: movieId,
        display_name: displayName,
        rating,
        review_text: reviewText,
        status: "approved",
        updated_at: new Date().toISOString()
      };

      if (existing.length) {
        await supabaseRequest(
          "cineflix_user_reviews?user_id=eq." +
          userId +
          "&movie_id=eq." +
          movieId,
          "PATCH",
          review
        );
      } else {
        await supabaseRequest(
          "cineflix_user_reviews",
          "POST",
          review
        );
      }

      return send(res, 200, {
        success: true,
        message: "Your review is now published."
      });
    }

    return send(res, 400, {
      error: "Unknown action"
    });

  } catch (error) {
    console.error("CINEFLIX community API error:", error);

    return send(res, 500, {
      error: "Something went wrong. Please try again."
    });
  }
};
                               
