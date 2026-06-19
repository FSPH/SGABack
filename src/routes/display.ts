import { Hono } from "hono";
import { DisplayController } from "../controllers/DisplayController.ts";


const display = new Hono();

// display.use(authMiddleware);

// Get display data for a specific panel or overall
display.get("/:panelId?", DisplayController.getDisplayData);

export default display;
