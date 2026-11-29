package com.etawatch.data

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.util.concurrent.TimeUnit

class PlacesRepository {

    private val client = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(10, TimeUnit.SECONDS)
        .build()

    suspend fun getSuggestions(
        input: String,
        apiKey: String,
        lat: Double? = null,
        lng: Double? = null
    ): List<String> = withContext(Dispatchers.IO) {
        try {
            // Places API (New). The classic autocomplete endpoint can't be enabled
            // on new Google Cloud projects.
            val payload = JsonObject().apply {
                addProperty("input", input)
                if (lat != null && lng != null) {
                    val center = JsonObject().apply {
                        addProperty("latitude", lat)
                        addProperty("longitude", lng)
                    }
                    val circle = JsonObject().apply {
                        add("center", center)
                        addProperty("radius", 50_000.0)
                    }
                    add("locationBias", JsonObject().apply { add("circle", circle) })
                }
            }
            val request = Request.Builder()
                .url("https://places.googleapis.com/v1/places:autocomplete")
                .addHeader("X-Goog-Api-Key", apiKey)
                .addHeader("X-Goog-FieldMask", "suggestions.placePrediction.text.text")
                .post(payload.toString().toRequestBody("application/json".toMediaType()))
                .build()
            val response = client.newCall(request).execute()
            if (!response.isSuccessful) return@withContext emptyList()

            val body = response.body?.string() ?: return@withContext emptyList()
            // No matches comes back as an empty object, with no "suggestions" field.
            val suggestions = JsonParser.parseString(body).asJsonObject
                .getAsJsonArray("suggestions") ?: return@withContext emptyList()
            suggestions.mapNotNull {
                it.asJsonObject.getAsJsonObject("placePrediction")
                    ?.getAsJsonObject("text")?.get("text")?.asString
            }.filter { it.isNotEmpty() }
        } catch (e: Exception) {
            emptyList()
        }
    }

    suspend fun reverseGeocode(lat: Double, lng: Double, apiKey: String): String? = withContext(Dispatchers.IO) {
        try {
            val url = "https://maps.googleapis.com/maps/api/geocode/json?latlng=$lat,$lng&key=$apiKey"
            val request = Request.Builder().url(url).build()
            val response = client.newCall(request).execute()
            if (!response.isSuccessful) return@withContext null

            val body = response.body?.string() ?: return@withContext null
            val json = JsonParser.parseString(body).asJsonObject
            if (json.get("status")?.asString != "OK") return@withContext null

            val results = json.getAsJsonArray("results") ?: return@withContext null
            if (results.size() == 0) return@withContext null
            results[0].asJsonObject.get("formatted_address")?.asString
        } catch (e: Exception) {
            null
        }
    }
}
